import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import {
  INDEX_STALE_AFTER_HOURS,
  TopK,
  compareRanked,
  indexAgeHours,
  matchesSearch,
  relevanceScore,
  type IndexManifest,
  type IndexedJob,
  type RankedJob,
  type SearchCriteria,
} from '../domain/job-index.js';
import {
  CompanyAccumulator,
  compareCompanies,
  type CompanyCriteria,
  type CompanyRecord,
} from '../domain/company-signals.js';
import { parseBoardTarget, type BoardTarget, type NormalizedJob } from '../domain/job-schema.js';
import type { IndexStore } from '../ports/index-store.js';
import type { JobSource } from '../ports/job-source.js';
import { IndexUnavailableError, readManifest } from './index-layout.js';

/** Read side of the job index, as used by search mode, MCP and companyDomains resolution. */
export interface JobIndexReader {
  readManifest(): Promise<IndexManifest | null>;
  /** Streams the jobs of one shard, line by line. */
  readShard(key: string): AsyncIterable<IndexedJob>;
  lookupDomain(domain: string): Promise<BoardTarget | null>;
  /** Domain -> `provider:slug` map of the live generation (companies mode); {} when unknown. */
  readDomainMap?(): Promise<Record<string, string>>;
}

export interface KvJobIndexOptions {
  /** How long a Standby process trusts its cached manifest/domain map (default 10 min). */
  cacheTtlMs?: number;
  clock?: () => number;
}

/**
 * Job index backed by the `ats-index` key-value store. The manifest and the domain map are
 * cached for `cacheTtlMs` so a long-lived Standby MCP server picks up new refreshes.
 */
export class KvJobIndex implements JobIndexReader {
  private manifestCache: { at: number; value: Promise<IndexManifest | null> } | null = null;
  private domainCache: { version: string; value: Promise<Record<string, string>> } | null = null;
  private readonly ttl: number;
  private readonly clock: () => number;

  constructor(
    private readonly store: IndexStore,
    options: KvJobIndexOptions = {},
  ) {
    this.ttl = options.cacheTtlMs ?? 600_000;
    this.clock = options.clock ?? Date.now;
  }

  readManifest(): Promise<IndexManifest | null> {
    const now = this.clock();
    if (!this.manifestCache || now - this.manifestCache.at > this.ttl) {
      const value = readManifest(this.store).catch((err: unknown) => {
        // Never cache a failure: the next call retries (Standby processes live long).
        this.manifestCache = null;
        // Never echo the store error: it may contain the store ID (the index's only secret).
        throw err instanceof IndexUnavailableError ? err : new IndexUnavailableError('the index store could not be read');
      });
      this.manifestCache = { at: now, value };
    }
    return this.manifestCache.value;
  }

  async *readShard(key: string): AsyncIterable<IndexedJob> {
    const bytes = await this.store.getBinary(key);
    if (!bytes) return;
    const lines = createInterface({
      input: Readable.from([Buffer.from(bytes)]).pipe(createGunzip()),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (line.length > 0) {
        yield JSON.parse(line) as IndexedJob;
      }
    }
  }

  async readDomainMap(): Promise<Record<string, string>> {
    const manifest = await this.readManifest();
    if (!manifest) return {};
    if (!this.domainCache || this.domainCache.version !== manifest.version) {
      const value = this.store
        .getJson<Record<string, string>>(manifest.domainsKey)
        .then((map) => map ?? {});
      this.domainCache = { version: manifest.version, value };
    }
    return this.domainCache.value;
  }

  async lookupDomain(domain: string): Promise<BoardTarget | null> {
    const board = (await this.readDomainMap())[domain];
    if (!board) return null;
    try {
      return parseBoardTarget(board);
    } catch {
      return null;
    }
  }
}

/** `missing`: no index published yet; `unavailable`: an index exists but cannot be read now. */
export type IndexStatus = 'ok' | 'missing' | 'unavailable';

export interface IndexSearchResult {
  status: IndexStatus;
  jobs: IndexedJob[];
  indexVersion?: string;
  indexUpdatedAt?: string;
  indexAgeHours?: number;
  stale: boolean;
  shardsScanned: number;
  jobsScanned: number;
  /** Jobs that matched the filters before truncation to maxItems. */
  matched: number;
  warning?: string;
}

/** Live manifest with its age, or why there is none (never charged). */
type LiveIndex =
  | {
      status: 'ok';
      manifest: IndexManifest;
      info: { indexVersion: string; indexUpdatedAt: string; indexAgeHours: number; stale: boolean; warning?: string };
    }
  | { status: 'missing' | 'unavailable'; warning: string };

async function openLiveIndex(index: JobIndexReader, now: Date): Promise<LiveIndex> {
  let manifest: IndexManifest | null;
  try {
    manifest = await index.readManifest();
  } catch (err) {
    if (!(err instanceof IndexUnavailableError)) throw err;
    return {
      status: 'unavailable',
      warning: `The shared job index is unavailable right now (${err.message}): nothing was searched and nothing was charged. Use mode "boards" or "companyDomains" meanwhile.`,
    };
  }
  if (!manifest) {
    return {
      status: 'missing',
      warning:
        'The shared job index has not been built yet (no MANIFEST in the ats-index store): nothing was searched and nothing was charged. Use mode "boards" or "companyDomains" meanwhile.',
    };
  }
  const ageHours = indexAgeHours(manifest.createdAt, now);
  const stale = ageHours > INDEX_STALE_AFTER_HOURS;
  return {
    status: 'ok',
    manifest,
    info: {
      indexVersion: manifest.version,
      indexUpdatedAt: manifest.createdAt,
      indexAgeHours: ageHours,
      stale,
      ...(stale
        ? {
            warning: `The job index is ${ageHours} h old (older than ${INDEX_STALE_AFTER_HOURS} h): some jobs may be closed and new ones missing. Use mode "boards" for live data.`,
          }
        : {}),
    },
  };
}

/**
 * Searches the whole index shard by shard, keeping only the best `maxItems` matches
 * (relevance, then recency) in memory: O(maxItems) memory regardless of index size.
 */
export async function searchJobIndex(
  index: JobIndexReader,
  criteria: SearchCriteria,
  now: Date,
): Promise<IndexSearchResult> {
  const live = await openLiveIndex(index, now);
  if (live.status !== 'ok') {
    return { status: live.status, jobs: [], stale: true, shardsScanned: 0, jobsScanned: 0, matched: 0, warning: live.warning };
  }

  const top = new TopK<RankedJob>(criteria.maxItems, compareRanked);
  let jobsScanned = 0;
  let matched = 0;
  let shardsScanned = 0;
  for (const shard of live.manifest.shards) {
    for await (const job of index.readShard(shard.key)) {
      jobsScanned += 1;
      if (matchesSearch(job, criteria, now)) {
        matched += 1;
        top.push({ score: relevanceScore(job, criteria), job });
      }
    }
    shardsScanned += 1;
  }

  return {
    status: 'ok',
    jobs: top.values().map((ranked) => ranked.job),
    ...live.info,
    shardsScanned,
    jobsScanned,
    matched,
  };
}

export interface CompanySearchResult {
  status: IndexStatus;
  companies: CompanyRecord[];
  indexVersion?: string;
  indexUpdatedAt?: string;
  indexAgeHours?: number;
  stale: boolean;
  jobsScanned: number;
  /** Companies that passed the filters before truncation to maxItems. */
  matched: number;
  warning?: string;
}

/**
 * Companies mode: streams the index shard by shard and aggregates each board's jobs into one
 * company record. A board lives in exactly one shard, so only the current shard's boards are
 * held in memory, plus the best `maxItems` records so far.
 */
export async function searchHiringCompanies(
  index: JobIndexReader,
  criteria: CompanyCriteria,
  now: Date,
): Promise<CompanySearchResult> {
  const live = await openLiveIndex(index, now);
  if (live.status !== 'ok') {
    return { status: live.status, companies: [], stale: true, jobsScanned: 0, matched: 0, warning: live.warning };
  }
  const manifest = live.manifest;
  const domains = new Map<string, string>();
  for (const [domain, board] of Object.entries((await index.readDomainMap?.()) ?? {})) {
    if (!domains.has(board.toLowerCase())) domains.set(board.toLowerCase(), domain);
  }

  const filters = jobCriteria(criteria);
  const providers = new Set(criteria.providers);
  const top = new TopK<CompanyRecord>(criteria.maxItems, compareCompanies(criteria.sortBy));
  let jobsScanned = 0;
  let matched = 0;
  for (const shard of manifest.shards) {
    const boards = new Map<string, CompanyAccumulator>();
    for await (const job of index.readShard(shard.key)) {
      jobsScanned += 1;
      if (providers.size > 0 && !providers.has(job.provider)) continue;
      const key = `${job.provider}:${job.companySlug}`;
      let acc = boards.get(key);
      if (!acc) {
        acc = new CompanyAccumulator(job.provider, job.companySlug);
        boards.set(key, acc);
      }
      acc.add(job, matchesSearch(job, filters, now));
    }
    for (const [key, acc] of boards) {
      if (acc.openJobs < criteria.minOpenJobs) continue;
      matched += 1;
      const companyDomain = domains.get(key.toLowerCase());
      top.push(acc.toRecord({ now, indexCreatedAt: manifest.createdAt, ...(companyDomain ? { companyDomain } : {}) }));
    }
  }

  return { status: 'ok', companies: top.values(), ...live.info, jobsScanned, matched };
}

/** Job-level filters of companies mode, in the shape of a search (same matching rules). */
function jobCriteria(criteria: CompanyCriteria): SearchCriteria {
  return {
    keywords: criteria.keywords,
    companies: [],
    locations: criteria.locations,
    departments: criteria.departments,
    providers: [],
    workplaceTypes: [],
    remoteOnly: criteria.remoteOnly,
    includeDescription: false,
    maxItems: criteria.maxItems,
  };
}

/**
 * Turns indexed jobs into dataset items. With `includeDescription`, re-fetches live only the
 * boards of the returned jobs (bounded concurrency); jobs no longer on their board keep a null
 * description and are counted in `descriptionsUnavailable`.
 */
export async function materializeIndexedJobs(
  jobs: IndexedJob[],
  options: {
    includeDescription: boolean;
    indexUpdatedAt: string;
    source: JobSource;
    concurrency?: number;
  },
): Promise<{ items: Array<NormalizedJob & { indexUpdatedAt: string }>; descriptionsUnavailable: number }> {
  const descriptions = new Map<string, string | null>();
  if (options.includeDescription && jobs.length > 0) {
    const boards = [...new Set(jobs.map((job) => `${job.provider}:${job.companySlug}`))];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < boards.length) {
        const board = boards[next++] as string;
        try {
          const live = await options.source.fetchBoardJobs(parseBoardTarget(board), {
            includeDescription: true,
            maxItems: 2000,
          });
          for (const job of live) descriptions.set(job.jobId, job.description);
        } catch {
          // board unavailable right now: descriptions stay null
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 4, boards.length) }, worker));
  }

  let descriptionsUnavailable = 0;
  const items = jobs.map((job) => {
    const description = descriptions.get(job.jobId) ?? null;
    if (options.includeDescription && description === null) descriptionsUnavailable += 1;
    // A record carried over from an earlier refresh reports when its board was really fetched.
    const { fetchedAt, firstSeenAt, ...rest } = job;
    void firstSeenAt;
    return { ...rest, description, indexUpdatedAt: fetchedAt ?? options.indexUpdatedAt };
  });
  return { items, descriptionsUnavailable };
}
