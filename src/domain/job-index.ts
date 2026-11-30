import { z } from 'zod';
import { registrableDomain } from './company-domain.js';
import {
  AtsProviderSchema,
  WorkplaceTypeSchema,
  type AtsProvider,
  type NormalizedJob,
} from './job-schema.js';

export { versionStamp } from './slug-discovery.js';

/** Searches report the index as stale (and say so) past this age. */
export const INDEX_STALE_AFTER_HOURS = 72;
export const DEFAULT_SHARD_COUNT = 64;

/** Carried-over records (board unreachable this time) are dropped once older than this. */
export const CARRY_MAX_AGE_HOURS = 72;

/**
 * Compact job record stored in the index shards: a NormalizedJob without description, plus
 * `fetchedAt` (when its board was last fetched successfully; older than the generation when the
 * record was carried over from a previous refresh) and, from schema 1.1, `firstSeenAt` (the
 * refresh that first found this job id; see hiring-history.ts).
 */
export type IndexedJob = Omit<
  NormalizedJob,
  'description' | 'companyDomain' | 'resolvedBoard' | 'indexUpdatedAt'
> & { fetchedAt?: string; firstSeenAt?: string };

export function toIndexedJob(job: NormalizedJob, fetchedAt?: string, firstSeenAt?: string): IndexedJob {
  const { description, companyDomain, resolvedBoard, indexUpdatedAt, ...rest } = job;
  void description;
  void companyDomain;
  void resolvedBoard;
  void indexUpdatedAt;
  return {
    ...rest,
    ...(fetchedAt ? { fetchedAt } : {}),
    ...(firstSeenAt ? { firstSeenAt } : {}),
  };
}

/** FNV-1a 32-bit hash of the lowercased board key, reduced to a shard number. */
export function shardOf(boardKey: string, shardCount: number): number {
  let hash = 0x811c9dc5;
  const key = boardKey.toLowerCase();
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % shardCount;
}

/** Hosts of the ATS themselves: a job URL there says nothing about the company domain. */
const ATS_DOMAINS = new Set([
  'greenhouse.io',
  'lever.co',
  'ashbyhq.com',
  'smartrecruiters.com',
  'workable.com',
  'recruitee.com',
  'personio.de',
  'personio.com',
  'teamtailor.com',
  'linkedin.com',
  'indeed.com',
]);

/**
 * Learns the company's own domain from the job URLs of a board: the most frequent registrable
 * domain that is not an ATS host (Greenhouse `absolute_url`, Recruitee/Teamtailor custom
 * career domains). Null when every URL stays on the ATS.
 */
export function learnBoardDomain(jobs: ReadonlyArray<Pick<NormalizedJob, 'jobUrl' | 'applyUrl'>>): string | null {
  const counts = new Map<string, number>();
  for (const job of jobs) {
    for (const url of [job.jobUrl, job.applyUrl]) {
      if (!url) continue;
      let host: string;
      try {
        host = new URL(url).hostname;
      } catch {
        continue;
      }
      const domain = registrableDomain(host);
      if (domain && !ATS_DOMAINS.has(domain)) {
        counts.set(domain, (counts.get(domain) ?? 0) + 1);
      }
    }
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [domain, count] of counts) {
    if (count > bestCount) {
      best = domain;
      bestCount = count;
    }
  }
  return best;
}

export const SearchCriteriaSchema = z.object({
  /** Any keyword must appear in title, department or company name. */
  keywords: z.array(z.string().trim().min(1)).default([]),
  /** Company name or slug substrings. */
  companies: z.array(z.string().trim().min(1)).default([]),
  /** Location substrings (city, country, "Remote"...). */
  locations: z.array(z.string().trim().min(1)).default([]),
  departments: z.array(z.string().trim().min(1)).default([]),
  providers: z.array(AtsProviderSchema).default([]),
  workplaceTypes: z.array(WorkplaceTypeSchema).default([]),
  remoteOnly: z.boolean().default(false),
  postedWithinDays: z.number().int().min(1).max(365).optional(),
  postedAfter: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'postedAfter must be YYYY-MM-DD')
    .optional(),
  includeDescription: z.boolean().default(false),
  maxItems: z.number().int().min(1).max(2000).default(100),
});
export type SearchCriteria = z.infer<typeof SearchCriteriaSchema>;

export function parseSearchCriteria(raw: unknown): SearchCriteria {
  return SearchCriteriaSchema.parse(raw ?? {});
}

const FILTER_LISTS = ['keywords', 'companies', 'locations', 'departments', 'providers', 'workplaceTypes'] as const;
const FILTER_SCALARS = ['postedWithinDays', 'postedAfter', 'maxItems', 'minOpenJobs', 'sortBy'] as const;
const FILTER_FLAGS = ['remoteOnly', 'includeDescription'] as const;
const MAX_LOGGED_VALUES = 20;
const MAX_LOGGED_CHARS = 80;

/**
 * The filters a search/companies run used, for the SUMMARY record (which niches users ask for).
 * Whitelisted filter fields only (never tokens, user or run identifiers), empty lists and false
 * flags dropped, at most 20 values of 80 characters per list (`<name>Total` keeps the real count).
 */
export function describeFilters(criteria: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of FILTER_LISTS) {
    const value = criteria[name];
    if (!Array.isArray(value) || value.length === 0) continue;
    out[name] = value.slice(0, MAX_LOGGED_VALUES).map((v) => String(v).slice(0, MAX_LOGGED_CHARS));
    if (value.length > MAX_LOGGED_VALUES) out[`${name}Total`] = value.length;
  }
  for (const name of FILTER_FLAGS) {
    if (criteria[name] === true) out[name] = true;
  }
  for (const name of FILTER_SCALARS) {
    const value = criteria[name];
    if (typeof value === 'number' || (typeof value === 'string' && value.length > 0)) {
      out[name] = typeof value === 'string' ? value.slice(0, MAX_LOGGED_CHARS) : value;
    }
  }
  return out;
}

function anyIncludes(haystack: string, needles: string[]): boolean {
  const lower = haystack.toLowerCase();
  return needles.some((needle) => lower.includes(needle.toLowerCase()));
}

function minPostedDate(criteria: SearchCriteria, today: Date): string | undefined {
  const bounds: string[] = [];
  if (criteria.postedAfter) bounds.push(criteria.postedAfter);
  if (criteria.postedWithinDays !== undefined) {
    const from = new Date(today.getTime() - criteria.postedWithinDays * 86_400_000);
    bounds.push(from.toISOString().slice(0, 10));
  }
  return bounds.sort().at(-1);
}

/** True when an indexed job satisfies every filter of the search. */
export function matchesSearch(job: IndexedJob, criteria: SearchCriteria, today: Date): boolean {
  if (criteria.providers.length > 0 && !criteria.providers.includes(job.provider)) return false;
  if (criteria.remoteOnly && !job.isRemote) return false;
  if (criteria.workplaceTypes.length > 0 && !criteria.workplaceTypes.includes(job.workplaceType)) {
    return false;
  }
  const minDate = minPostedDate(criteria, today);
  if (minDate !== undefined && (job.postedAt === null || job.postedAt < minDate)) return false;
  if (
    criteria.keywords.length > 0 &&
    !anyIncludes(`${job.title} ${job.department ?? ''} ${job.companyName}`, criteria.keywords)
  ) {
    return false;
  }
  if (
    criteria.companies.length > 0 &&
    !anyIncludes(`${job.companyName} ${job.companySlug}`, criteria.companies)
  ) {
    return false;
  }
  if (criteria.locations.length > 0 && !anyIncludes(job.location, criteria.locations)) return false;
  if (criteria.departments.length > 0 && !anyIncludes(job.department ?? '', criteria.departments)) {
    return false;
  }
  return true;
}

/** Keyword relevance: a title hit weighs 3, company 2, department 1 (0 without keywords). */
export function relevanceScore(job: IndexedJob, criteria: SearchCriteria): number {
  let score = 0;
  const title = job.title.toLowerCase();
  const company = `${job.companyName} ${job.companySlug}`.toLowerCase();
  const department = (job.department ?? '').toLowerCase();
  for (const raw of criteria.keywords) {
    const kw = raw.toLowerCase();
    if (title.includes(kw)) score += 3;
    if (company.includes(kw)) score += 2;
    if (department.includes(kw)) score += 1;
  }
  return score;
}

export interface RankedJob {
  score: number;
  job: IndexedJob;
}

/** Best first: higher score, then newer postedAt (undated last), then jobId. */
export function compareRanked(a: RankedJob, b: RankedJob): number {
  if (a.score !== b.score) return b.score - a.score;
  const pa = a.job.postedAt;
  const pb = b.job.postedAt;
  if (pa !== pb) {
    if (pa === null) return 1;
    if (pb === null) return -1;
    return pb.localeCompare(pa);
  }
  return a.job.jobId.localeCompare(b.job.jobId);
}

/**
 * Keeps only the best `k` items seen so far (memory O(k)): items are buffered up to 2k and
 * then sorted and truncated, which is amortised O(log k) per push.
 */
export class TopK<T> {
  private items: T[] = [];

  constructor(
    private readonly k: number,
    private readonly compare: (a: T, b: T) => number,
  ) {}

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.k * 2) {
      this.compact();
    }
  }

  get size(): number {
    return this.items.length;
  }

  values(): T[] {
    this.compact();
    return [...this.items];
  }

  private compact(): void {
    this.items.sort(this.compare);
    this.items.length = Math.min(this.items.length, this.k);
  }
}

export function indexAgeHours(createdAt: string, now: Date): number {
  return Math.round(((now.getTime() - Date.parse(createdAt)) / 3_600_000) * 10) / 10;
}

/**
 * Deterministic pseudo-random sample (boards ordered by hash of their key), used for
 * measurement runs on a subset of the index.
 */
export function sampleBoards<T extends { provider: AtsProvider; slug: string }>(
  boards: readonly T[],
  size: number,
): T[] {
  return [...boards]
    .map((board) => ({ board, h: shardOf(`sample|${board.provider}:${board.slug}`, 2 ** 31) }))
    .sort((a, b) => a.h - b.h)
    .slice(0, size)
    .map((entry) => entry.board);
}

export const ShardInfoSchema = z.object({
  key: z.string(),
  jobs: z.number().int(),
  bytes: z.number().int(),
});

export const ProviderStatsSchema = z.object({
  boards: z.number().int(),
  ok: z.number().int(),
  failed: z.number().int(),
  empty: z.number().int(),
  jobs: z.number().int(),
  /** Failed boards whose previous records were carried over. */
  carried: z.number().int().optional(),
});
export type ProviderStats = z.infer<typeof ProviderStatsSchema>;

/**
 * Version of the index layout written by this build (`major.minor`). Readers accept any minor
 * of their major (minors only add optional fields) and refuse other majors. 1.0 = manifests
 * written before the field existed; 1.1 adds `firstSeenAt` on job records and the daily rollup.
 */
export const INDEX_SCHEMA_VERSION = '1.1';
export const SUPPORTED_SCHEMA_MAJOR = 1;

/**
 * Layout version of a raw MANIFEST: its `schemaVersion`, or `<schema>.0` for manifests written
 * before `schemaVersion` existed. Null when neither field is usable.
 */
export function manifestSchemaVersion(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as { schemaVersion?: unknown; schema?: unknown };
  if (typeof record.schemaVersion === 'string' && /^\d+\.\d+$/.test(record.schemaVersion)) {
    return record.schemaVersion;
  }
  if (record.schemaVersion === undefined && typeof record.schema === 'number' && Number.isInteger(record.schema)) {
    return `${record.schema}.0`;
  }
  return null;
}

export const IndexManifestSchema = z.object({
  /** Kept at 1 for the whole 1.x line: builds older than schemaVersion require it. */
  schema: z.literal(1),
  schemaVersion: z.string().regex(/^\d+\.\d+$/).default('1.0'),
  version: z.string(),
  createdAt: z.string(),
  durationMs: z.number(),
  slugIndexVersion: z.string(),
  shardCount: z.number().int(),
  shards: z.array(ShardInfoSchema),
  /** Key of the domain -> board map learned in this refresh. */
  domainsKey: z.string(),
  domainsCount: z.number().int(),
  boardsTotal: z.number().int(),
  jobsTotal: z.number().int(),
  byProvider: z.record(z.string(), ProviderStatsSchema),
  /** First failed boards (capped), with the error message. */
  failedBoards: z.array(z.object({ board: z.string(), error: z.string() })),
  failedBoardsTotal: z.number().int(),
  /** Boards/jobs copied from the previous generation because the board failed transiently. */
  carriedBoards: z.number().int().default(0),
  carriedJobs: z.number().int().default(0),
  /** Providers suspended for the rest of the run after repeated HTTP 429. */
  rateLimitedProviders: z.array(z.string()).default([]),
  sample: z.number().int().nullable(),
  /** Key of the daily per-board rollup written with this generation (schema 1.1+). */
  rollupKey: z.string().optional(),
});
export type IndexManifest = z.infer<typeof IndexManifestSchema>;

/** Owner-only `refresh-index` input (never billed, gated by INDEX_REFRESH_TOKEN). */
export const RefreshInputSchema = z.object({
  refreshToken: z.string().optional(),
  /** Rebuild SLUG_INDEX from Common Crawl before refreshing jobs (auto when missing). */
  discoverSlugs: z.boolean().default(false),
  /** Collections to read (`latest` = newest); add an older one for ATS that now block CCBot. */
  cdxCollections: z.array(z.string().trim().min(1)).min(1).default(['latest']),
  /** Extra boards (`provider:slug` or ATS URLs) added to the slug index on discovery. */
  seedBoards: z.array(z.string().trim().min(1)).default([]),
  maxCdxPagesPerQuery: z.number().int().min(1).optional(),
  /** Only rebuild the slug index, do not fetch jobs. */
  skipJobRefresh: z.boolean().default(false),
  refreshSampleSize: z.number().int().min(1).optional(),
  refreshProviders: z.array(AtsProviderSchema).default([]),
  refreshConcurrency: z.number().int().min(1).max(20).default(20),
  refreshPerProviderConcurrency: z.number().int().min(1).max(20).default(6),
});
export type RefreshInput = z.infer<typeof RefreshInputSchema>;
