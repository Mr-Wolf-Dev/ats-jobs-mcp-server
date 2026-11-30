import { timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { createGunzip, createGzip, gzipSync, type Gzip } from 'node:zlib';
import { buildRollupRow, previousFirstSeen, type RollupRow } from '../domain/hiring-history.js';
import {
  CARRY_MAX_AGE_HOURS,
  DEFAULT_SHARD_COUNT,
  learnBoardDomain,
  INDEX_SCHEMA_VERSION,
  sampleBoards,
  shardOf,
  toIndexedJob,
  versionStamp,
  type IndexManifest,
  type IndexedJob,
  type ProviderStats,
} from '../domain/job-index.js';
import type { AtsProvider } from '../domain/job-schema.js';
import type { SlugIndexEntry } from '../domain/slug-discovery.js';
import type { IndexStore } from '../ports/index-store.js';
import type { JobSource } from '../ports/job-source.js';
import { HttpStatusError } from '../shared/http-client.js';
import {
  DOMAINS_PREFIX,
  KEYS,
  ROLLUP_PART_PREFIX,
  SHARD_PREFIX,
  domainsKey,
  readManifest,
  readSlugIndex,
  rollupKey,
  rollupPartKey,
  shardKey,
  versionOfKey,
} from './index-layout.js';

/**
 * `refresh-index` crawls every board in the index at the owner's expense, so it only runs when
 * the Actor has the `INDEX_REFRESH_TOKEN` secret env var and the input carries the same value.
 */
export function assertRefreshAuthorized(
  inputToken: string | undefined,
  envToken: string | undefined,
): void {
  const denied = new Error(
    'mode "refresh-index" is reserved for the Actor owner (INDEX_REFRESH_TOKEN mismatch). Use mode "search" to query the shared index.',
  );
  if (!envToken || !inputToken) throw denied;
  const a = Buffer.from(inputToken);
  const b = Buffer.from(envToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw denied;
}

export interface RefreshIndexOptions {
  /** Boards fetched in parallel (payloads in flight), default 20. */
  concurrency?: number;
  /** Boards of one provider in flight at once (one API host per provider), default 6. */
  perProviderConcurrency?: number;
  shardCount?: number;
  /** Jobs kept per board (pagination cap), default 2000. */
  maxJobsPerBoard?: number;
  /**
   * Minimum gap between two board starts of the same provider (rate limit). Defaults to
   * DEFAULT_PROVIDER_INTERVAL_MS; pass a map to override (0 disables).
   */
  providerIntervalMs?: Partial<Record<AtsProvider, number>>;
  /** Pause after an HTTP 429 before the provider's next board, default 60 s. */
  rateLimitCooldownMs?: number;
  /** Hard cap per board including pagination and retries, default 300 s (big Lever boards). */
  boardTimeoutMs?: number;
  /** Refresh only a deterministic sample of this many boards (trial run, never published). */
  sampleSize?: number;
  providers?: AtsProvider[];
  /** Minimum share of reachable boards (404s excluded) needed to publish, default 0.5. */
  minSuccessRatio?: number;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface RefreshReport {
  /** `trial`: partial run (sample/providers), measured but never published. */
  status: 'published' | 'aborted' | 'trial';
  reason?: string;
  manifest: IndexManifest;
  peakInFlight: number;
  peakRssMb: number;
}

const GONE_AFTER_404S = 3;
/** Consecutive HTTP 429 after which a provider is suspended for the rest of the run. */
const RATE_LIMIT_STRIKES = 3;
/**
 * Tighter in-flight caps for ATS whose tenants share one backend and answer 429 quickly
 * (seen on Personio and Workable from a single IP), applied on top of perProviderConcurrency.
 */
const PROVIDER_CAPS: Partial<Record<AtsProvider, number>> = { personio: 2, workable: 2 };
/**
 * Workable and Personio answered HTTP 429 to almost every board after a few minutes at
 * ~200 boards/min from one Apify IP (full run of 2026-11-30): start at most one board per
 * second there. Personio also costs a robots.txt request per board (one host per tenant).
 */
export const DEFAULT_PROVIDER_INTERVAL_MS: Partial<Record<AtsProvider, number>> = {
  workable: 1000,
  personio: 1000,
};
const MAX_FAILED_LISTED = 200;
const EMPTY_MEANS_UNKNOWN: ReadonlySet<AtsProvider> = new Set(['smartrecruiters']);

class ShardWriter {
  private readonly gzip: Gzip = createGzip({ level: 6 });
  private readonly chunks: Buffer[] = [];
  private readonly finished: Promise<void>;
  jobs = 0;
  remaining = 0;
  /** Lowercased keys of boards in this shard that failed transiently (carry-over candidates). */
  readonly carry = new Set<string>();
  /** Daily rollup rows of the boards fetched into this shard. */
  readonly rollup: RollupRow[] = [];

  constructor() {
    this.gzip.on('data', (chunk: Buffer) => this.chunks.push(chunk));
    this.finished = new Promise((resolve, reject) => {
      this.gzip.on('end', () => resolve());
      this.gzip.on('error', reject);
    });
  }

  write(line: string): void {
    this.gzip.write(line);
    this.jobs += 1;
  }

  async finish(): Promise<Buffer> {
    this.gzip.end();
    await this.finished;
    return Buffer.concat(this.chunks);
  }
}

function emptyStats(): ProviderStats {
  return { boards: 0, ok: 0, failed: 0, empty: 0, jobs: 0 };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`board timeout after ${ms} ms (${label})`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Outcome accounting of one shard, merged into the run totals only once the shard is written. */
interface ShardAccount {
  byProvider: Record<string, ProviderStats>;
  failedBoards: IndexManifest['failedBoards'];
  failed: number;
  gone: number;
  ok: number;
  jobs: number;
  carriedBoards: number;
  carriedJobs: number;
  domains: Array<[string, { board: string; jobs: number }]>;
  health: Array<[string, number | null]>;
}

function emptyAccount(): ShardAccount {
  return {
    byProvider: {},
    failedBoards: [],
    failed: 0,
    gone: 0,
    ok: 0,
    jobs: 0,
    carriedBoards: 0,
    carriedJobs: 0,
    domains: [],
    health: [],
  };
}

/** Checkpoint written after every shard, so a migrated run resumes the same generation. */
interface RefreshState {
  version: string;
  startedAt: string;
  slugIndexVersion: string;
  shardCount: number;
  completedShards: number[];
  shards: IndexManifest['shards'];
  totals: ShardAccount;
}

/**
 * What the previous generation stored in one shard. A board always hashes to the same shard
 * (same shardCount), so the previous jobs of every board of shard N are in previous shard N:
 * first-seen times are carried shard by shard and never need all 400k ids in memory.
 */
interface PreviousShard {
  bytes: Buffer | null;
  /** Job id -> first-seen time. */
  firstSeen: Map<string, string>;
  /** Lowercased board key -> jobs stored for it. */
  boardJobs: Map<string, number>;
}

async function* ndjsonLines(bytes: Buffer): AsyncIterable<string> {
  const lines = createInterface({ input: Readable.from([bytes]).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line) yield line;
  }
}

/** A checkpoint older than this is ignored (the next run starts a fresh generation). */
const RESUME_MAX_AGE_MS = 6 * 3_600_000;

function mergeAccount(into: ShardAccount, from: ShardAccount): void {
  for (const [provider, stats] of Object.entries(from.byProvider)) {
    const target = (into.byProvider[provider] ??= emptyStats());
    target.boards += stats.boards;
    target.ok += stats.ok;
    target.failed += stats.failed;
    target.empty += stats.empty;
    target.jobs += stats.jobs;
    if (stats.carried) target.carried = (target.carried ?? 0) + stats.carried;
  }
  for (const failed of from.failedBoards) {
    if (into.failedBoards.length < MAX_FAILED_LISTED) into.failedBoards.push(failed);
  }
  into.failed += from.failed;
  into.gone += from.gone;
  into.ok += from.ok;
  into.jobs += from.jobs;
  into.carriedBoards += from.carriedBoards;
  into.carriedJobs += from.carriedJobs;
  into.domains.push(...from.domains);
  into.health.push(...from.health);
}

/**
 * Re-fetches every board of the slug index and publishes a new index generation:
 * compact job records (no descriptions) streamed into gzipped NDJSON shards by hash of the
 * board key, a domain -> board map, then the MANIFEST pointer, written last so readers never
 * see a half-written generation. The previous generation stays as rollback; older ones are
 * deleted. Memory stays bounded: one payload per in-flight board plus open gzip shards.
 * A checkpoint after each shard lets a run restarted by a platform migration resume.
 */
export async function refreshJobIndex(
  store: IndexStore,
  source: JobSource,
  options: RefreshIndexOptions,
): Promise<RefreshReport> {
  const log = options.log ?? (() => undefined);
  const now = (options.now ?? (() => new Date()))();
  const concurrency = Math.max(1, options.concurrency ?? 20);
  const perProvider = Math.max(1, options.perProviderConcurrency ?? 6);
  const shardCount = options.shardCount ?? DEFAULT_SHARD_COUNT;
  const maxJobsPerBoard = options.maxJobsPerBoard ?? 2000;
  const boardTimeoutMs = options.boardTimeoutMs ?? 300_000;
  const minSuccessRatio = options.minSuccessRatio ?? 0.5;
  const intervals = options.providerIntervalMs ?? DEFAULT_PROVIDER_INTERVAL_MS;
  const cooldownMs = options.rateLimitCooldownMs ?? 60_000;
  const isTrial =
    options.sampleSize !== undefined || (options.providers !== undefined && options.providers.length > 0);
  const nextStart = new Map<AtsProvider, number>();
  const strikes = new Map<AtsProvider, number>();
  /** When the provider's last cooldown started: 429s of requests started earlier are one burst. */
  const cooldownSince = new Map<AtsProvider, number>();
  const suspended = new Set<AtsProvider>();
  const t0 = Date.now();

  const slugIndex = await readSlugIndex(store);
  if (!slugIndex || slugIndex.boards.length === 0) {
    throw new Error('No SLUG_INDEX in the index store: run refresh-index with discoverSlugs first.');
  }
  const baseHealth = (await store.getJson<Record<string, number>>(KEYS.boardHealth)) ?? {};
  // A live manifest this build cannot read (newer major) is not used for carry-over.
  const previous = await readManifest(store).catch((err: unknown) => {
    log(`refresh: previous MANIFEST ignored (${err instanceof Error ? err.message : String(err)})`);
    return null;
  });
  const carrySource = previous && previous.shardCount === shardCount ? previous : null;

  // Resume an interrupted generation (platform migration) when its checkpoint is recent.
  const state = isTrial ? null : await store.getJson<RefreshState>(KEYS.refreshState);
  const resume =
    state &&
    state.slugIndexVersion === slugIndex.version &&
    state.shardCount === shardCount &&
    now.getTime() - Date.parse(state.startedAt) < RESUME_MAX_AGE_MS
      ? state
      : null;
  const started = resume ? new Date(resume.startedAt) : now;
  const version = resume ? resume.version : versionStamp(started);
  const completed = new Set(resume?.completedShards ?? []);
  const totals: ShardAccount = resume ? resume.totals : emptyAccount();
  const shardInfo: IndexManifest['shards'] = resume ? [...resume.shards] : [];
  if (resume) {
    log(`refresh: resuming generation ${version} (${completed.size}/${shardCount} shards already written)`);
  }

  let boards: SlugIndexEntry[] = slugIndex.boards.filter(
    (b) => (baseHealth[`${b.provider}:${b.slug}`] ?? 0) < GONE_AFTER_404S,
  );
  if (options.providers && options.providers.length > 0) {
    const wanted = new Set(options.providers);
    boards = boards.filter((b) => wanted.has(b.provider));
  }
  if (options.sampleSize !== undefined) {
    boards = sampleBoards(boards, options.sampleSize);
  }

  // Shards are processed in order (bounded open writers), starting from a per-run rotated shard:
  // a per-IP quota that cuts a provider off mid-run then covers different boards each run.
  const rotation = shardOf(`rotation|${version}`, shardCount);
  const allTasks = boards
    .map((entry) => {
      const key = `${entry.provider}:${entry.slug}`;
      const shard = shardOf(key, shardCount);
      return { entry, key, shard, order: (shard - rotation + shardCount) % shardCount };
    })
    .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
  const tasks = allTasks.filter((task) => !completed.has(task.shard));

  const writers = new Map<number, ShardWriter>();
  const accounts = new Map<number, ShardAccount>();
  for (const task of tasks) {
    let writer = writers.get(task.shard);
    if (!writer) {
      writer = new ShardWriter();
      writers.set(task.shard, writer);
      accounts.set(task.shard, emptyAccount());
    }
    writer.remaining += 1;
  }

  let checkpointChain: Promise<void> = Promise.resolve();
  const checkpoint = (): Promise<void> => {
    if (isTrial) return checkpointChain;
    const snapshot: RefreshState = structuredClone({
      version,
      startedAt: started.toISOString(),
      slugIndexVersion: slugIndex.version,
      shardCount,
      completedShards: [...completed],
      shards: shardInfo,
      totals,
    });
    checkpointChain = checkpointChain.then(() => store.setJson(KEYS.refreshState, snapshot));
    return checkpointChain;
  };

  /** Previous generation's records of one shard, loaded once per shard and dropped when it is written. */
  const previousShards = new Map<number, Promise<PreviousShard | null>>();
  const loadPreviousShard = (shard: number): Promise<PreviousShard | null> => {
    let pending = previousShards.get(shard);
    if (!pending) {
      pending = (async () => {
        if (!carrySource) return null;
        const prevKey = carrySource.shards.find((s) => s.key === shardKey(carrySource.version, shard))?.key;
        const raw = prevKey ? await store.getBinary(prevKey) : null;
        const bytes = raw ? Buffer.from(raw) : null;
        const firstSeen = new Map<string, string>();
        const boardJobs = new Map<string, number>();
        if (bytes) {
          for await (const line of ndjsonLines(bytes)) {
            const job = JSON.parse(line) as IndexedJob;
            firstSeen.set(job.jobId, previousFirstSeen(job, carrySource.createdAt));
            const board = `${job.provider}:${job.companySlug}`.toLowerCase();
            boardJobs.set(board, (boardJobs.get(board) ?? 0) + 1);
          }
        }
        return { bytes, firstSeen, boardJobs };
      })();
      previousShards.set(shard, pending);
    }
    return pending;
  };

  /** Copies the previous generation's records of transiently failed boards (<= 72 h old). */
  const carryOver = async (shard: number, writer: ShardWriter, account: ShardAccount): Promise<void> => {
    if (!carrySource || writer.carry.size === 0) return;
    const bytes = (await loadPreviousShard(shard))?.bytes;
    if (!bytes) return;
    const minFetched = new Date(started.getTime() - CARRY_MAX_AGE_HOURS * 3_600_000).toISOString();
    const carriedHere = new Set<string>();
    for await (const line of ndjsonLines(bytes)) {
      const job = JSON.parse(line) as IndexedJob;
      const boardKey = `${job.provider}:${job.companySlug}`.toLowerCase();
      if (!writer.carry.has(boardKey)) continue;
      const fetchedAt = job.fetchedAt ?? carrySource.createdAt;
      if (fetchedAt < minFetched) continue;
      const firstSeenAt = previousFirstSeen(job, carrySource.createdAt);
      writer.write(`${JSON.stringify({ ...job, fetchedAt, firstSeenAt })}\n`);
      account.carriedJobs += 1;
      account.jobs += 1;
      if (!carriedHere.has(boardKey)) {
        carriedHere.add(boardKey);
        account.carriedBoards += 1;
        const stats = (account.byProvider[job.provider] ??= emptyStats());
        stats.carried = (stats.carried ?? 0) + 1;
      }
    }
  };

  const writeShard = async (shard: number, writer: ShardWriter, account: ShardAccount): Promise<void> => {
    await carryOver(shard, writer, account);
    const bytes = await writer.finish();
    const key = shardKey(version, shard);
    await store.setBinary(key, bytes, 'application/gzip');
    if (!isTrial && writer.rollup.length > 0) {
      // Persisted with the shard, so a run resumed after a migration keeps these rows.
      const rows = writer.rollup.map((row) => `${JSON.stringify(row)}\n`).join('');
      await store.setBinary(rollupPartKey(version, shard), gzipSync(rows), 'application/gzip');
    }
    previousShards.delete(shard);
    shardInfo.push({ key, jobs: writer.jobs, bytes: bytes.length });
    mergeAccount(totals, account);
    completed.add(shard);
    await checkpoint();
  };

  // Scheduler: global limit + per-provider limit; a worker takes the first pending board whose
  // provider has a free slot, so one slow provider never idles the whole pool.
  const taken = new Uint8Array(tasks.length);
  let head = 0;
  const active = new Map<AtsProvider, number>();
  let inFlight = 0;
  let peakInFlight = 0;
  let peakRss = process.memoryUsage().rss;
  let waiters: Array<() => void> = [];
  let done = 0;
  let jobsSeen = 0;
  let failedSeen = 0;

  /** Next runnable task, null when all are taken, or how long to wait (ms, null = a release). */
  const pick = (): (typeof tasks)[number] | null | { waitMs: number | null } => {
    while (head < tasks.length && taken[head]) head += 1;
    if (head >= tasks.length) return null;
    const nowMs = Date.now();
    let soonest: number | null = null;
    const blocked = new Set<AtsProvider>();
    for (let i = head; i < tasks.length; i += 1) {
      const task = tasks[i];
      if (!task || taken[i] || blocked.has(task.entry.provider)) continue;
      const provider = task.entry.provider;
      // While a provider is answering 429, probe it with one request at a time.
      const limit =
        (strikes.get(provider) ?? 0) > 0 && !suspended.has(provider)
          ? 1
          : Math.min(perProvider, PROVIDER_CAPS[provider] ?? perProvider);
      if ((active.get(provider) ?? 0) >= limit) {
        blocked.add(provider);
        continue;
      }
      const notBefore = suspended.has(provider) ? 0 : (nextStart.get(provider) ?? 0);
      if (notBefore > nowMs) {
        soonest = soonest === null ? notBefore - nowMs : Math.min(soonest, notBefore - nowMs);
        blocked.add(provider);
        continue;
      }
      const gap = suspended.has(provider) ? 0 : (intervals[provider] ?? 0);
      if (gap > 0) nextStart.set(provider, nowMs + gap);
      taken[i] = 1;
      return task;
    }
    return { waitMs: soonest };
  };

  const runTask = async (task: (typeof tasks)[number]): Promise<void> => {
    const { entry, key } = task;
    const account = accounts.get(task.shard) ?? emptyAccount();
    const writer = writers.get(task.shard);
    const stats = (account.byProvider[entry.provider] ??= emptyStats());
    stats.boards += 1;
    const fetchedAt = started.toISOString();
    const startedAt = Date.now();
    try {
      if (suspended.has(entry.provider)) {
        throw new Error(`rate limited: ${entry.provider} suspended for the rest of this run after repeated HTTP 429`);
      }
      const jobs = await withTimeout(
        source.fetchBoardJobs(
          { provider: entry.provider, companySlug: entry.slug },
          { includeDescription: false, maxItems: maxJobsPerBoard },
        ),
        boardTimeoutMs,
        key,
      );
      const previousShard = await loadPreviousShard(task.shard);
      for (const job of jobs) {
        const firstSeenAt = previousShard?.firstSeen.get(job.jobId) ?? fetchedAt;
        writer?.write(`${JSON.stringify(toIndexedJob(job, fetchedAt, firstSeenAt))}\n`);
      }
      strikes.set(entry.provider, 0);
      if (jobs.length === 0) {
        stats.empty += 1;
        account.health.push([key, EMPTY_MEANS_UNKNOWN.has(entry.provider) ? (baseHealth[key] ?? 0) + 1 : null]);
      } else {
        stats.ok += 1;
        account.health.push([key, null]);
        const domain = learnBoardDomain(jobs);
        if (domain) account.domains.push([domain, { board: key, jobs: jobs.length }]);
      }
      if (!isTrial) {
        writer?.rollup.push(
          buildRollupRow({
            provider: entry.provider,
            slug: entry.slug,
            companyName: jobs[0]?.companyName ?? entry.slug,
            domain: entry.domain ?? (jobs.length > 0 ? learnBoardDomain(jobs) : null),
            jobs,
            previous: previousShard
              ? { jobIds: previousShard.firstSeen, boardJobs: previousShard.boardJobs.get(key.toLowerCase()) ?? 0 }
              : null,
            fetchedAt,
          }),
        );
      }
      account.ok += 1;
      account.jobs += jobs.length;
      stats.jobs += jobs.length;
      jobsSeen += jobs.length;
    } catch (err) {
      stats.failed += 1;
      account.failed += 1;
      failedSeen += 1;
      const gone =
        err instanceof HttpStatusError && (err.statusCode === 404 || err.statusCode === 410);
      if (gone) {
        account.gone += 1;
        account.health.push([key, (baseHealth[key] ?? 0) + 1]);
      } else {
        writer?.carry.add(key.toLowerCase());
      }
      const sameBurst = startedAt < (cooldownSince.get(entry.provider) ?? -1);
      if (
        err instanceof HttpStatusError &&
        err.statusCode === 429 &&
        !suspended.has(entry.provider) &&
        !sameBurst
      ) {
        cooldownSince.set(entry.provider, Date.now());
        const count = (strikes.get(entry.provider) ?? 0) + 1;
        strikes.set(entry.provider, count);
        nextStart.set(entry.provider, Date.now() + Math.max(err.retryAfterMs ?? 0, cooldownMs));
        if (count >= RATE_LIMIT_STRIKES) {
          suspended.add(entry.provider);
          log(
            `refresh: ${entry.provider} answered HTTP 429 ${count} times in a row; suspended for the rest of this run (its boards keep their previous records for up to ${CARRY_MAX_AGE_HOURS} h)`,
          );
        }
      }
      if (account.failedBoards.length < MAX_FAILED_LISTED) {
        account.failedBoards.push({ board: key, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (writer) {
      writer.remaining -= 1;
      if (writer.remaining === 0) {
        writers.delete(task.shard);
        accounts.delete(task.shard);
        await writeShard(task.shard, writer, account);
      }
    }
    done += 1;
    if (done % 250 === 0) {
      const mem = process.memoryUsage();
      const mb = (n: number) => Math.round(n / 1048576);
      log(
        `refresh: ${done}/${tasks.length} boards, ${jobsSeen} jobs, ${failedSeen} failed, rss ${mb(mem.rss)} MB heap ${mb(mem.heapUsed)} MB external ${mb(mem.external)} MB, ${writers.size} shards open`,
      );
    }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const task = pick();
      if (task === null) return;
      if ('waitMs' in task) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          if (task.waitMs !== null) setTimeout(resolve, task.waitMs);
        });
        continue;
      }
      const provider = task.entry.provider;
      active.set(provider, (active.get(provider) ?? 0) + 1);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await runTask(task);
      } finally {
        inFlight -= 1;
        active.set(provider, (active.get(provider) ?? 1) - 1);
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
        const wake = waiters;
        waiters = [];
        for (const resolve of wake) resolve();
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(tasks.length, 1)) }, worker));
  await checkpointChain;

  // Shards without any board are still written, so every generation has shardCount shards.
  for (let shard = 0; shard < shardCount; shard += 1) {
    if (!shardInfo.some((s) => s.key === shardKey(version, shard))) {
      await writeShard(shard, new ShardWriter(), emptyAccount());
    }
  }
  shardInfo.sort((a, b) => a.key.localeCompare(b.key));

  const domains = new Map<string, { board: string; jobs: number }>();
  for (const entry of slugIndex.boards) {
    if (entry.domain) domains.set(entry.domain, { board: `${entry.provider}:${entry.slug}`, jobs: 0 });
  }
  for (const [domain, candidate] of totals.domains) {
    const known = domains.get(domain);
    if (!known || known.jobs < candidate.jobs) domains.set(domain, candidate);
  }
  const health: Record<string, number> = { ...baseHealth };
  for (const [key, value] of totals.health) {
    if (value === null) delete health[key];
    else health[key] = value;
  }

  const domainMap = Object.fromEntries([...domains].map(([domain, v]) => [domain, v.board]));
  const manifest: IndexManifest = {
    schema: 1,
    schemaVersion: INDEX_SCHEMA_VERSION,
    version,
    createdAt: started.toISOString(),
    durationMs: Date.now() - t0,
    slugIndexVersion: slugIndex.version,
    shardCount,
    shards: shardInfo,
    domainsKey: domainsKey(version),
    domainsCount: domains.size,
    boardsTotal: allTasks.length,
    jobsTotal: totals.jobs,
    byProvider: totals.byProvider,
    failedBoards: totals.failedBoards,
    failedBoardsTotal: totals.failed,
    carriedBoards: totals.carriedBoards,
    carriedJobs: totals.carriedJobs,
    rateLimitedProviders: [...suspended].sort(),
    sample: options.sampleSize ?? null,
  };
  const peakRssMb = Math.round(peakRss / 1048576);

  await store.setJson(KEYS.boardHealth, health);
  if (!isTrial) {
    await store.delete(KEYS.refreshState);
  }

  const reachable = allTasks.length - totals.gone;
  const ratio = reachable > 0 ? totals.ok / reachable : 0;
  if (ratio < minSuccessRatio) {
    for (const key of [
      ...(await store.listKeys(`${SHARD_PREFIX}${version}`)),
      ...(await store.listKeys(ROLLUP_PART_PREFIX)),
    ]) {
      await store.delete(key);
    }
    const reason = `success ratio ${ratio.toFixed(2)} below ${minSuccessRatio} (${totals.failed - totals.gone} boards failed without 404): previous index kept`;
    log(`refresh aborted: ${reason}`);
    return { status: 'aborted', reason, manifest, peakInFlight, peakRssMb };
  }

  if (isTrial) {
    // A partial index must never replace the live one: keep the report, drop the shards.
    await store.setJson(KEYS.manifestTrial, manifest);
    for (const key of await store.listKeys(`${SHARD_PREFIX}${version}`)) {
      await store.delete(key);
    }
    log(
      `refresh trial ${version}: ${allTasks.length} boards, ${totals.jobs} jobs, ${totals.failed} failed (${totals.gone} gone), peak RSS ${peakRssMb} MB; live index untouched`,
    );
    return { status: 'trial', manifest, peakInFlight, peakRssMb };
  }

  await store.setJson(manifest.domainsKey, domainMap);

  // Daily rollup: the per-shard parts in shard order (concatenated gzip members are one valid
  // gzip stream), then the parts are dropped, including leftovers of abandoned runs.
  const partKeys = (await store.listKeys(`${ROLLUP_PART_PREFIX}${version}.`)).sort();
  const parts: Buffer[] = [];
  for (const key of partKeys) {
    const part = await store.getBinary(key);
    if (part) parts.push(Buffer.from(part));
  }
  manifest.rollupKey = rollupKey(started);
  await store.setBinary(manifest.rollupKey, parts.length > 0 ? Buffer.concat(parts) : gzipSync(''), 'application/gzip');
  for (const key of await store.listKeys(ROLLUP_PART_PREFIX)) {
    await store.delete(key);
  }

  const live = await store.getJson<IndexManifest>(KEYS.manifest);
  if (live) {
    await store.setJson(KEYS.manifestPrevious, live);
  }
  await store.setJson(KEYS.manifest, manifest);

  // Garbage-collect generations other than the live one and the rollback one.
  const keep = new Set([version, live?.version].filter(Boolean));
  for (const prefix of [SHARD_PREFIX, DOMAINS_PREFIX]) {
    for (const key of await store.listKeys(prefix)) {
      const keyVersion = versionOfKey(key);
      if (keyVersion && !keep.has(keyVersion)) {
        await store.delete(key);
      }
    }
  }

  log(
    `refresh published ${version}: ${allTasks.length} boards, ${totals.jobs} jobs, ${totals.failed} failed (${totals.gone} gone), ${totals.carriedBoards} boards carried over, ${domains.size} domains, peak RSS ${peakRssMb} MB`,
  );
  return { status: 'published', manifest, peakInFlight, peakRssMb };
}
