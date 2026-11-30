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
import { parseBoardTarget, type BoardTarget, type NormalizedJob } from '../domain/job-schema.js';
import type { IndexStore } from '../ports/index-store.js';
import type { JobSource } from '../ports/job-source.js';
import { readManifest } from './index-layout.js';

/** Read side of the job index, as used by search mode, MCP and companyDomains resolution. */
export interface JobIndexReader {
  readManifest(): Promise<IndexManifest | null>;
  /** Streams the jobs of one shard, line by line. */
  readShard(key: string): AsyncIterable<IndexedJob>;
  lookupDomain(domain: string): Promise<BoardTarget | null>;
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
      const value = readManifest(this.store).catch(() => null);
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

  async lookupDomain(domain: string): Promise<BoardTarget | null> {
    const manifest = await this.readManifest();
    if (!manifest) return null;
    if (!this.domainCache || this.domainCache.version !== manifest.version) {
      const value = this.store
        .getJson<Record<string, string>>(manifest.domainsKey)
        .then((map) => map ?? {});
      this.domainCache = { version: manifest.version, value };
    }
    const board = (await this.domainCache.value)[domain];
    if (!board) return null;
    try {
      return parseBoardTarget(board);
    } catch {
      return null;
    }
  }
}

export interface IndexSearchResult {
  status: 'ok' | 'missing';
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

/**
 * Searches the whole index shard by shard, keeping only the best `maxItems` matches
 * (relevance, then recency) in memory: O(maxItems) memory regardless of index size.
 */
export async function searchJobIndex(
  index: JobIndexReader,
  criteria: SearchCriteria,
  now: Date,
): Promise<IndexSearchResult> {
  const manifest = await index.readManifest();
  if (!manifest) {
    return {
      status: 'missing',
      jobs: [],
      stale: true,
      shardsScanned: 0,
      jobsScanned: 0,
      matched: 0,
      warning:
        'The shared job index has not been built yet (no MANIFEST in the ats-index store): nothing was searched and nothing was charged. Use mode "boards" or "companyDomains" meanwhile.',
    };
  }

  const top = new TopK<RankedJob>(criteria.maxItems, compareRanked);
  let jobsScanned = 0;
  let matched = 0;
  let shardsScanned = 0;
  for (const shard of manifest.shards) {
    for await (const job of index.readShard(shard.key)) {
      jobsScanned += 1;
      if (matchesSearch(job, criteria, now)) {
        matched += 1;
        top.push({ score: relevanceScore(job, criteria), job });
      }
    }
    shardsScanned += 1;
  }

  const ageHours = indexAgeHours(manifest.createdAt, now);
  const stale = ageHours > INDEX_STALE_AFTER_HOURS;
  return {
    status: 'ok',
    jobs: top.values().map((ranked) => ranked.job),
    indexVersion: manifest.version,
    indexUpdatedAt: manifest.createdAt,
    indexAgeHours: ageHours,
    stale,
    shardsScanned,
    jobsScanned,
    matched,
    ...(stale
      ? {
          warning: `The job index is ${ageHours} h old (older than ${INDEX_STALE_AFTER_HOURS} h): some jobs may be closed and new ones missing. Use mode "boards" for live data.`,
        }
      : {}),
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
    const { fetchedAt, ...rest } = job;
    return { ...rest, description, indexUpdatedAt: fetchedAt ?? options.indexUpdatedAt };
  });
  return { items, descriptionsUnavailable };
}
