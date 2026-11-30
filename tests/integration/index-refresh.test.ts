import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  KEYS,
  readManifest,
  writeSlugIndex,
} from '../../src/adapters/index-layout.js';
import {
  assertRefreshAuthorized,
  refreshJobIndex,
} from '../../src/adapters/index-refresh.js';
import { MemoryIndexStore } from '../../src/adapters/memory-index-store.js';
import type { IndexedJob } from '../../src/domain/job-index.js';
import type { BoardTarget, NormalizedJob } from '../../src/domain/job-schema.js';
import { SlugIndexAccumulator } from '../../src/domain/slug-discovery.js';
import type { JobSource } from '../../src/ports/job-source.js';
import { HttpStatusError } from '../../src/shared/http-client.js';

function makeJob(target: BoardTarget, i: number): NormalizedJob {
  return {
    jobId: `${target.provider}:${target.companySlug}:${i}`,
    provider: target.provider,
    companySlug: target.companySlug,
    companyName: target.companySlug.toUpperCase(),
    title: `Engineer ${i}`,
    department: 'Engineering',
    location: 'Remote',
    workplaceType: 'remote',
    isRemote: true,
    employmentType: null,
    seniority: 'mid',
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    postedAt: '2026-11-2' + String(i % 10),
    jobUrl: `https://${target.companySlug}.com/jobs/${i}`,
    applyUrl: null,
    description: 'should never be stored',
  };
}

async function seedSlugIndex(store: MemoryIndexStore, boards: string[]): Promise<void> {
  const acc = new SlugIndexAccumulator();
  for (const board of boards) {
    const [provider, slug] = board.split(':') as [BoardTarget['provider'], string];
    acc.addBoard({ provider, companySlug: slug });
  }
  await writeSlugIndex(
    store,
    acc.toIndex({ createdAt: '2026-11-29T00:00:00.000Z', collections: ['CC-MAIN-2026-47'], failedPages: [] }),
  );
}

function decodeShard(bytes: Uint8Array): IndexedJob[] {
  return gunzipSync(bytes)
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as IndexedJob);
}

const okSource = (
  jobsPerBoard = 3,
  gone: string[] = [],
  broken: string[] = [],
): JobSource & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    async fetchBoardJobs(target, options) {
      calls.push(`${target.provider}:${target.companySlug}`);
      expect(options.includeDescription).toBe(false);
      if (gone.includes(target.companySlug)) {
        throw new HttpStatusError(404, `https://ats/${target.companySlug}`);
      }
      if (broken.includes(target.companySlug)) {
        throw new HttpStatusError(503, `https://ats/${target.companySlug}`);
      }
      return Array.from({ length: jobsPerBoard }, (_, i) => makeJob(target, i));
    },
  };
};

describe('assertRefreshAuthorized', () => {
  it('requires the INDEX_REFRESH_TOKEN env secret and a matching input token', () => {
    expect(() => assertRefreshAuthorized('abc', undefined)).toThrow(/owner/);
    expect(() => assertRefreshAuthorized('abc', '')).toThrow(/owner/);
    expect(() => assertRefreshAuthorized(undefined, 'secret')).toThrow(/owner/);
    expect(() => assertRefreshAuthorized('wrong', 'secret')).toThrow(/owner/);
    expect(() => assertRefreshAuthorized('secret', 'secret')).not.toThrow();
  });
});

describe('refreshJobIndex', () => {
  it('writes every shard, a domain map and switches the manifest last', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, ['greenhouse:alpha', 'lever:beta', 'ashby:gamma', 'workable:dead']);
    const order: string[] = [];
    const setJson = store.setJson.bind(store);
    const setBinary = store.setBinary.bind(store);
    store.setJson = async (key, value) => {
      order.push(key);
      await setJson(key, value);
    };
    store.setBinary = async (key, value, ct) => {
      order.push(key);
      await setBinary(key, value, ct);
    };

    const report = await refreshJobIndex(store, okSource(3, ['dead']), {
      shardCount: 4,
      now: () => new Date('2026-11-30T06:00:00Z'),
    });

    expect(report.status).toBe('published');
    const manifest = await readManifest(store);
    expect(manifest).not.toBeNull();
    expect(manifest?.version).toBe('20261130T060000Z');
    expect(manifest?.shards).toHaveLength(4);
    expect(manifest?.jobsTotal).toBe(9);
    expect(manifest?.boardsTotal).toBe(4);
    expect(manifest?.failedBoardsTotal).toBe(1);
    expect(manifest?.failedBoards[0]?.board).toBe('workable:dead');
    expect(manifest?.byProvider.greenhouse).toEqual({ boards: 1, ok: 1, failed: 0, empty: 0, jobs: 3 });
    expect(manifest?.byProvider.workable).toEqual({ boards: 1, ok: 0, failed: 1, empty: 0, jobs: 0 });

    const all: IndexedJob[] = [];
    for (const shard of manifest?.shards ?? []) {
      const bytes = await store.getBinary(shard.key);
      expect(bytes).not.toBeNull();
      const jobs = decodeShard(bytes as Uint8Array);
      expect(jobs).toHaveLength(shard.jobs);
      all.push(...jobs);
    }
    expect(all).toHaveLength(9);
    expect(all[0]).not.toHaveProperty('description');

    const domains = await store.getJson<Record<string, string>>(manifest?.domainsKey ?? '');
    expect(domains).toMatchObject({ 'alpha.com': 'greenhouse:alpha', 'beta.com': 'lever:beta' });

    // MANIFEST is the very last write, after all shards and the domain map.
    expect(order.at(-1)).toBe(KEYS.manifest);
    expect(order.filter((k) => k.startsWith('jobs.'))).toHaveLength(4);
    expect(order.indexOf(manifest?.domainsKey ?? '')).toBeLessThan(order.indexOf(KEYS.manifest));

    const health = await store.getJson<Record<string, number>>(KEYS.boardHealth);
    expect(health).toEqual({ 'workable:dead': 1 });
  });

  it('keeps the previous generation for rollback and garbage-collects older ones', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, ['greenhouse:alpha', 'lever:beta']);
    const hours = ['2026-11-30T00:00:00Z', '2026-11-30T12:00:00Z', '2026-12-01T00:00:00Z'];
    for (const h of hours) {
      await refreshJobIndex(store, okSource(), { shardCount: 2, now: () => new Date(h) });
    }
    const current = await readManifest(store);
    const previous = await store.getJson<{ version: string }>(KEYS.manifestPrevious);
    expect(current?.version).toBe('20261201T000000Z');
    expect(previous?.version).toBe('20261130T120000Z');
    const jobKeys = await store.listKeys('jobs.');
    expect(jobKeys.every((k) => k.includes('20261201T000000Z') || k.includes('20261130T120000Z'))).toBe(true);
    expect(jobKeys).toHaveLength(4);
    expect(await store.listKeys('domains.')).toHaveLength(2);
  });

  it('does not switch the manifest when too many boards fail (404s do not count as outage)', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, ['greenhouse:alpha']);
    await refreshJobIndex(store, okSource(), { shardCount: 2, now: () => new Date('2026-11-30T00:00:00Z') });
    await seedSlugIndex(store, ['greenhouse:alpha', 'lever:a', 'lever:b', 'lever:c']);

    const report = await refreshJobIndex(store, okSource(3, [], ['alpha', 'a', 'b']), {
      shardCount: 2,
      now: () => new Date('2026-11-30T12:00:00Z'),
    });

    expect(report.status).toBe('aborted');
    expect(report.reason).toMatch(/success ratio/);
    expect((await readManifest(store))?.version).toBe('20261130T000000Z');
    expect(await store.listKeys('jobs.20261130T120000Z')).toEqual([]);

    // The same failures as 404 (dead slugs) publish: they are excluded from the ratio.
    const ok = await refreshJobIndex(store, okSource(3, ['alpha', 'a', 'b']), {
      shardCount: 2,
      now: () => new Date('2026-11-30T13:00:00Z'),
    });
    expect(ok.status).toBe('published');
  });

  it('respects global and per-provider concurrency limits', async () => {
    const store = new MemoryIndexStore();
    const boards = [
      ...Array.from({ length: 30 }, (_, i) => `greenhouse:g${i}`),
      ...Array.from({ length: 30 }, (_, i) => `lever:l${i}`),
    ];
    await seedSlugIndex(store, boards);
    let inFlight = 0;
    let peak = 0;
    const perProvider = new Map<string, number>();
    let peakProvider = 0;
    const source: JobSource = {
      async fetchBoardJobs(target) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        const p = (perProvider.get(target.provider) ?? 0) + 1;
        perProvider.set(target.provider, p);
        peakProvider = Math.max(peakProvider, p);
        await new Promise((r) => setTimeout(r, 3));
        perProvider.set(target.provider, (perProvider.get(target.provider) ?? 1) - 1);
        inFlight -= 1;
        return [makeJob(target, 1)];
      },
    };
    const report = await refreshJobIndex(store, source, {
      concurrency: 8,
      perProviderConcurrency: 5,
      shardCount: 8,
    });
    expect(report.status).toBe('published');
    expect(peak).toBeLessThanOrEqual(8);
    expect(peak).toBeGreaterThan(1);
    expect(peakProvider).toBeLessThanOrEqual(5);
    expect((await readManifest(store))?.jobsTotal).toBe(60);
  });

  it('caps Personio and Workable (shared infrastructure, quick to answer 429) at 2 in flight', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, [
      ...Array.from({ length: 20 }, (_, i) => `personio:p${i}`),
      ...Array.from({ length: 20 }, (_, i) => `workable:w${i}`),
      ...Array.from({ length: 20 }, (_, i) => `greenhouse:g${i}`),
    ]);
    const live = new Map<string, number>();
    const peak = new Map<string, number>();
    const source: JobSource = {
      async fetchBoardJobs(target) {
        const n = (live.get(target.provider) ?? 0) + 1;
        live.set(target.provider, n);
        peak.set(target.provider, Math.max(peak.get(target.provider) ?? 0, n));
        await new Promise((r) => setTimeout(r, 2));
        live.set(target.provider, (live.get(target.provider) ?? 1) - 1);
        return [makeJob(target, 1)];
      },
    };
    await refreshJobIndex(store, source, {
      concurrency: 20,
      perProviderConcurrency: 6,
      shardCount: 4,
      providerIntervalMs: {},
    });
    expect(peak.get('personio')).toBeLessThanOrEqual(2);
    expect(peak.get('workable')).toBeLessThanOrEqual(2);
    expect(peak.get('greenhouse')).toBeGreaterThan(2);
  });

  it('spaces request starts per provider with a minimum interval (rate limit, not just concurrency)', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, [
      ...Array.from({ length: 5 }, (_, i) => `workable:w${i}`),
      ...Array.from({ length: 5 }, (_, i) => `greenhouse:g${i}`),
    ]);
    const starts: Record<string, number[]> = {};
    const source: JobSource = {
      async fetchBoardJobs(target) {
        (starts[target.provider] ??= []).push(Date.now());
        return [makeJob(target, 1)];
      },
    };
    await refreshJobIndex(store, source, {
      shardCount: 2,
      providerIntervalMs: { workable: 40 },
    });
    const w = starts.workable ?? [];
    expect(w).toHaveLength(5);
    for (let i = 1; i < w.length; i += 1) {
      expect((w[i] ?? 0) - (w[i - 1] ?? 0)).toBeGreaterThanOrEqual(35);
    }
    const g = starts.greenhouse ?? [];
    expect((g.at(-1) ?? 0) - (g[0] ?? 0)).toBeLessThan(100);
  });

  it('refreshes only a deterministic sample, filters providers and skips boards gone 3 times', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, [
      ...Array.from({ length: 20 }, (_, i) => `greenhouse:g${i}`),
      'lever:only',
    ]);
    await store.setJson(KEYS.boardHealth, { 'greenhouse:g0': 3 });

    const source = okSource(1);
    const report = await refreshJobIndex(store, source, {
      shardCount: 2,
      sampleSize: 5,
      providers: ['greenhouse'],
    });
    // A partial run is a trial: it never replaces the live index and leaves no shards behind.
    expect(report.status).toBe('trial');
    expect(source.calls).toHaveLength(5);
    expect(source.calls).not.toContain('greenhouse:g0');
    expect(source.calls.every((c) => c.startsWith('greenhouse:'))).toBe(true);
    expect(await readManifest(store)).toBeNull();
    const trial = await store.getJson<{ sample: number; jobsTotal: number }>(KEYS.manifestTrial);
    expect(trial).toMatchObject({ sample: 5, jobsTotal: 5 });
    expect(await store.listKeys('jobs.')).toEqual([]);
    expect(await store.listKeys('domains.')).toEqual([]);
  });

  it('fails clearly when no slug index exists', async () => {
    await expect(refreshJobIndex(new MemoryIndexStore(), okSource(), {})).rejects.toThrow(
      /SLUG_INDEX/,
    );
  });

  it('carries over jobs of boards that failed transiently (429/5xx), with their original fetchedAt, for up to 72 h', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, ['greenhouse:alpha', 'workable:beta', 'lever:gone']);
    const opts = { shardCount: 2, providerIntervalMs: {}, rateLimitCooldownMs: 1 };
    await refreshJobIndex(store, okSource(2), { ...opts, now: () => new Date('2026-11-30T00:00:00Z') });

    // beta answers 429, gone answers 404: beta is carried, gone is not.
    const flaky: JobSource = {
      async fetchBoardJobs(target) {
        if (target.companySlug === 'beta') throw new HttpStatusError(429, 'https://ats/beta', 0);
        if (target.companySlug === 'gone') throw new HttpStatusError(404, 'https://ats/gone');
        return [makeJob(target, 0)];
      },
    };
    await refreshJobIndex(store, flaky, { ...opts, now: () => new Date('2026-11-30T12:00:00Z') });
    const m2 = await readManifest(store);
    const jobs2: IndexedJob[] = [];
    for (const shard of m2?.shards ?? []) jobs2.push(...decodeShard((await store.getBinary(shard.key)) as Uint8Array));
    const beta = jobs2.filter((j) => j.companySlug === 'beta');
    expect(beta).toHaveLength(2);
    expect(beta[0]?.fetchedAt).toBe('2026-11-30T00:00:00.000Z');
    expect(jobs2.find((j) => j.companySlug === 'alpha')?.fetchedAt).toBe('2026-11-30T12:00:00.000Z');
    expect(jobs2.some((j) => j.companySlug === 'gone')).toBe(false);
    expect(m2).toMatchObject({ carriedBoards: 1, carriedJobs: 2, jobsTotal: 3 });
    expect(m2?.byProvider.workable).toMatchObject({ failed: 1, carried: 1 });

    // 80 h after the last real fetch, carried jobs are dropped rather than served stale.
    await refreshJobIndex(store, flaky, { ...opts, now: () => new Date('2026-12-03T08:00:00Z') });
    const m3 = await readManifest(store);
    const jobs3: IndexedJob[] = [];
    for (const shard of m3?.shards ?? []) jobs3.push(...decodeShard((await store.getBinary(shard.key)) as Uint8Array));
    expect(jobs3.some((j) => j.companySlug === 'beta')).toBe(false);
    expect(m3?.carriedBoards).toBe(0);
  });

  it('stops calling a provider for the rest of the run after 3 consecutive 429s', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, [
      ...Array.from({ length: 12 }, (_, i) => `workable:w${i}`),
      'greenhouse:alpha',
    ]);
    const calls: string[] = [];
    const source: JobSource = {
      async fetchBoardJobs(target) {
        calls.push(`${target.provider}:${target.companySlug}`);
        if (target.provider === 'workable') throw new HttpStatusError(429, 'https://ats/w', 0);
        return [makeJob(target, 0)];
      },
    };
    const report = await refreshJobIndex(store, source, {
      shardCount: 2,
      providerIntervalMs: {},
      rateLimitCooldownMs: 1,
      minSuccessRatio: 0,
    });
    // 2 concurrent first requests may count as one burst: 3 or 4 calls, never all 12.
    const workableCalls = calls.filter((c) => c.startsWith('workable:')).length;
    expect(workableCalls).toBeGreaterThanOrEqual(3);
    expect(workableCalls).toBeLessThanOrEqual(4);
    expect(calls).toContain('greenhouse:alpha');
    expect(report.manifest.byProvider.workable).toMatchObject({ boards: 12, failed: 12 });
    expect(report.manifest.rateLimitedProviders).toEqual(['workable']);
  });

  it('rotates the shard order between runs so a per-IP quota covers different boards', async () => {
    const boards = Array.from({ length: 40 }, (_, i) => `greenhouse:g${i}`);
    const firstCalls: string[] = [];
    for (const when of ['2026-11-30T00:00:00Z', '2026-11-30T12:00:00Z']) {
      const store = new MemoryIndexStore();
      await seedSlugIndex(store, boards);
      const calls: string[] = [];
      const source: JobSource = {
        async fetchBoardJobs(target) {
          calls.push(target.companySlug);
          return [makeJob(target, 0)];
        },
      };
      await refreshJobIndex(store, source, { shardCount: 8, concurrency: 1, now: () => new Date(when) });
      firstCalls.push(calls[0] ?? '');
    }
    expect(firstCalls[0]).not.toBe(firstCalls[1]);
  });

  it('counts a burst of concurrent 429s as one strike (no suspension when the provider recovers)', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, Array.from({ length: 20 }, (_, i) => `greenhouse:g${i}`));
    let calls = 0;
    const source: JobSource = {
      async fetchBoardJobs(target) {
        calls += 1;
        const n = calls;
        await new Promise((r) => setTimeout(r, 5));
        // The first 6 requests (all in flight together) answer 429, then the API recovers.
        if (n <= 6) throw new HttpStatusError(429, 'https://ats/g', 0);
        return [makeJob(target, 0)];
      },
    };
    const report = await refreshJobIndex(store, source, {
      shardCount: 2,
      perProviderConcurrency: 6,
      providerIntervalMs: {},
      rateLimitCooldownMs: 1,
      minSuccessRatio: 0,
    });
    expect(report.manifest.rateLimitedProviders).toEqual([]);
    expect(report.manifest.byProvider.greenhouse).toMatchObject({ ok: 14, failed: 6 });
  });

  it('resumes the same generation after a platform migration, skipping shards already written', async () => {
    const store = new MemoryIndexStore();
    const boards = Array.from({ length: 40 }, (_, i) => `greenhouse:g${i}`);
    await seedSlugIndex(store, boards);
    const opts = { shardCount: 4, concurrency: 1, providerIntervalMs: {} };

    // First attempt: the process dies (migration) while writing the 3rd shard.
    const setBinary = store.setBinary.bind(store);
    let writes = 0;
    store.setBinary = async (key, value, ct) => {
      writes += 1;
      if (writes === 3) throw new Error('migrated');
      await setBinary(key, value, ct);
    };
    const first = okSource(1);
    await expect(
      refreshJobIndex(store, first, { ...opts, now: () => new Date('2026-11-30T06:00:00Z') }),
    ).rejects.toThrow(/migrated/);
    expect(await readManifest(store)).toBeNull();
    store.setBinary = setBinary;

    // Restarted process: same generation, only the unfinished shards are fetched again.
    const second = okSource(1);
    const report = await refreshJobIndex(store, second, {
      ...opts,
      now: () => new Date('2026-11-30T06:20:00Z'),
    });
    expect(report.status).toBe('published');
    const manifest = await readManifest(store);
    expect(manifest?.version).toBe('20261130T060000Z');
    expect(manifest?.jobsTotal).toBe(40);
    expect(manifest?.boardsTotal).toBe(40);
    expect(manifest?.shards).toHaveLength(4);
    expect(second.calls.length).toBeLessThan(40);
    expect(new Set([...first.calls, ...second.calls]).size).toBe(40);
    expect(await store.getJson(KEYS.refreshState)).toBeNull();
  });
});

/** Decodes a (possibly multi-member) gzip NDJSON record. */
function decodeRows<T>(bytes: Uint8Array | null): T[] {
  if (!bytes) return [];
  return gunzipSync(bytes)
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

async function allJobs(store: MemoryIndexStore): Promise<IndexedJob[]> {
  const manifest = await readManifest(store);
  const jobs: IndexedJob[] = [];
  for (const shard of manifest?.shards ?? []) jobs.push(...decodeShard((await store.getBinary(shard.key)) as Uint8Array));
  return jobs;
}

/** Source whose open job ids per board can change between refreshes. */
function mutableSource(boards: Record<string, number[]>, gone: string[] = []): JobSource {
  return {
    async fetchBoardJobs(target) {
      const key = `${target.provider}:${target.companySlug}`;
      if (gone.includes(key)) throw new HttpStatusError(404, `https://ats/${key}`);
      return (boards[key] ?? []).map((i) => ({
        ...makeJob(target, i),
        department: i % 2 === 0 ? 'Engineering' : 'Sales',
      }));
    },
  };
}

interface RollupRowLike {
  provider: string;
  slug: string;
  companyName: string;
  domain?: string;
  openJobs: number;
  departments: Record<string, number>;
  newJobs: number | null;
  previousOpenJobs: number | null;
  fetchedAt: string;
}

describe('refresh history (first seen + daily rollup)', () => {
  const T1 = '2026-12-01T06:00:00Z';
  const T2 = '2026-12-03T06:00:00Z';
  const T3 = '2026-12-05T06:00:00Z';
  const opts = { shardCount: 4, providerIntervalMs: {} };

  it('stamps firstSeenAt on new job ids and carries it from the previous generation by job id', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, ['greenhouse:alpha', 'lever:beta']);
    const boards: Record<string, number[]> = { 'greenhouse:alpha': [0, 1, 2], 'lever:beta': [5] };
    await refreshJobIndex(store, mutableSource(boards), { ...opts, now: () => new Date(T1) });
    expect((await allJobs(store)).every((j) => j.firstSeenAt === '2026-12-01T06:00:00.000Z')).toBe(true);

    boards['greenhouse:alpha'] = [1, 2, 3];
    await refreshJobIndex(store, mutableSource(boards), { ...opts, now: () => new Date(T2) });
    const seen = Object.fromEntries((await allJobs(store)).map((j) => [j.jobId, j.firstSeenAt]));
    expect(seen).toEqual({
      'greenhouse:alpha:1': '2026-12-01T06:00:00.000Z',
      'greenhouse:alpha:2': '2026-12-01T06:00:00.000Z',
      'greenhouse:alpha:3': '2026-12-03T06:00:00.000Z',
      'lever:beta:5': '2026-12-01T06:00:00.000Z',
    });
  });

  it('dates jobs of a legacy generation (no firstSeenAt) to when that generation fetched them', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, ['greenhouse:alpha']);
    const boards: Record<string, number[]> = { 'greenhouse:alpha': [0, 1] };
    await refreshJobIndex(store, mutableSource(boards), { ...opts, now: () => new Date(T1) });
    // Rewrite the live shards as build 0.1.11 wrote them: no firstSeenAt.
    for (const shard of (await readManifest(store))?.shards ?? []) {
      const legacy = decodeShard((await store.getBinary(shard.key)) as Uint8Array)
        .map(({ firstSeenAt, ...rest }) => (void firstSeenAt, `${JSON.stringify(rest)}\n`))
        .join('');
      await store.setBinary(shard.key, gzipSync(legacy), 'application/gzip');
    }
    boards['greenhouse:alpha'] = [1, 2];
    await refreshJobIndex(store, mutableSource(boards), { ...opts, now: () => new Date(T2) });
    const seen = Object.fromEntries((await allJobs(store)).map((j) => [j.jobId, j.firstSeenAt]));
    expect(seen).toEqual({
      'greenhouse:alpha:1': '2026-12-01T06:00:00.000Z',
      'greenhouse:alpha:2': '2026-12-03T06:00:00.000Z',
    });
  });

  it('writes an append-only daily rollup per board that generation cleanup never deletes', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, ['greenhouse:alpha', 'lever:beta', 'ashby:empty', 'workable:dead']);
    const boards: Record<string, number[]> = { 'greenhouse:alpha': [0, 1, 2], 'lever:beta': [5], 'ashby:empty': [] };
    const source = () => mutableSource(boards, ['workable:dead']);

    await refreshJobIndex(store, source(), { ...opts, now: () => new Date(T1) });
    const first = decodeRows<RollupRowLike>(await store.getBinary('rollup.20261201'));
    // One row per board fetched successfully (empty boards included, 404s not).
    expect(first.map((r) => `${r.provider}:${r.slug}`).sort()).toEqual(['ashby:empty', 'greenhouse:alpha', 'lever:beta']);
    expect(first.find((r) => r.slug === 'alpha')).toEqual({
      provider: 'greenhouse',
      slug: 'alpha',
      companyName: 'ALPHA',
      domain: 'alpha.com',
      openJobs: 3,
      departments: { Engineering: 2, Sales: 1 },
      newJobs: null,
      previousOpenJobs: null,
      fetchedAt: '2026-12-01T06:00:00.000Z',
    });
    expect(first.find((r) => r.slug === 'empty')).toMatchObject({ openJobs: 0, departments: {} });

    boards['greenhouse:alpha'] = [1, 2, 3, 4];
    await refreshJobIndex(store, source(), { ...opts, now: () => new Date(T2) });
    await refreshJobIndex(store, source(), { ...opts, now: () => new Date(T3) });

    const second = decodeRows<RollupRowLike>(await store.getBinary('rollup.20261203'));
    expect(second.find((r) => r.slug === 'alpha')).toMatchObject({ openJobs: 4, newJobs: 2, previousOpenJobs: 3 });
    expect(second.find((r) => r.slug === 'beta')).toMatchObject({ openJobs: 1, newJobs: 0, previousOpenJobs: 1 });
    // Three generations later all three days are still there; the generation GC kept only 2 of jobs.
    expect((await store.listKeys('rollup.')).sort()).toEqual(['rollup.20261201', 'rollup.20261203', 'rollup.20261205']);
    expect((await readManifest(store))?.rollupKey).toBe('rollup.20261205');
    expect(await store.listKeys('rollup-part.')).toEqual([]);
  });

  it('writes no rollup for aborted or trial refreshes and leaves no partial files behind', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, ['greenhouse:alpha', 'lever:a', 'lever:b']);
    const report = await refreshJobIndex(store, okSource(1, [], ['a', 'b']), { ...opts, now: () => new Date(T1) });
    expect(report.status).toBe('aborted');
    const trial = await refreshJobIndex(store, okSource(1), { ...opts, sampleSize: 2, now: () => new Date(T2) });
    expect(trial.status).toBe('trial');
    expect(await store.listKeys('rollup')).toEqual([]);
  });

  it('keeps every rollup row across a platform migration (per-shard parts survive the restart)', async () => {
    const store = new MemoryIndexStore();
    await seedSlugIndex(store, Array.from({ length: 40 }, (_, i) => `greenhouse:g${i}`));
    const runOpts = { shardCount: 4, concurrency: 1, providerIntervalMs: {} };
    const setBinary = store.setBinary.bind(store);
    let shardWrites = 0;
    store.setBinary = async (key, value, ct) => {
      if (key.startsWith('jobs.') && ++shardWrites === 3) throw new Error('migrated');
      await setBinary(key, value, ct);
    };
    await expect(refreshJobIndex(store, okSource(1), { ...runOpts, now: () => new Date(T1) })).rejects.toThrow(/migrated/);
    store.setBinary = setBinary;
    await refreshJobIndex(store, okSource(1), { ...runOpts, now: () => new Date('2026-12-01T06:20:00Z') });
    const rows = decodeRows<RollupRowLike>(await store.getBinary('rollup.20261201'));
    expect(rows).toHaveLength(40);
    expect(new Set(rows.map((r) => r.slug)).size).toBe(40);
  });
});
