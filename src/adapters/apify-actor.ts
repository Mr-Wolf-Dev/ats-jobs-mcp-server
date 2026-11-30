import { Actor } from 'apify';
import { parseCompanyCriteria, type CompanyRecord } from '../domain/company-signals.js';
import { filterAndDeduplicateJobs } from '../domain/job-filter.js';
import { RefreshInputSchema, describeFilters, parseSearchCriteria } from '../domain/job-index.js';
import {
  parseActorInput,
  parseRunMode,
  type NormalizedJob,
  type ParsedActorInput,
} from '../domain/job-schema.js';
import type { IndexStore } from '../ports/index-store.js';
import type { JobSource } from '../ports/job-source.js';
import type { BillingMeter } from '../shared/billing-meter.js';
import { httpTraffic } from '../shared/http-client.js';
import { openApifyIndexStore } from './apify-index-store.js';
import { AtsHttpClient, fetchAllBoards, type FailedBoard } from './ats-http-client.js';
import { CdxClient, buildSlugIndex } from './cdx-client.js';
import { boardKey, CompanyBoardResolver, type BoardResolution } from './company-resolver.js';
import { readSlugIndex, writeSlugIndex } from './index-layout.js';
import { assertRefreshAuthorized, refreshJobIndex } from './index-refresh.js';
import {
  KvJobIndex,
  materializeIndexedJobs,
  searchHiringCompanies,
  searchJobIndex,
  type IndexStatus,
  type JobIndexReader,
} from './index-search.js';

export type AtsBillingEvent = 'job-extracted' | 'mcp-query' | 'company-record';

export interface ResolvedCompany {
  domain: string;
  board: string;
  /** Jobs delivered for this company after filters. */
  jobs: number;
  /** Job URLs are on the company domain (false = matched by slug only, verify namesakes). */
  domainMatch: boolean;
  /** `index` = matched through the job index domain map, `slug-guess` = v0 probing. */
  matchedBy?: 'index' | 'slug-guess';
  note?: string;
}

export interface UnresolvedCompany {
  domain: string;
  reason: string;
  errors: string[];
}

export interface ExtractionSummary {
  resolved: ResolvedCompany[];
  unresolved: UnresolvedCompany[];
  /** Domains not probed because maxItems was already reached (never charged). */
  skipped: string[];
  failedBoards: FailedBoard[];
  totalJobs: number;
}

export interface SearchRunSummary {
  mode: 'search';
  indexStatus: IndexStatus;
  indexVersion: string | null;
  indexUpdatedAt: string | null;
  indexAgeHours: number | null;
  stale: boolean;
  warning: string | null;
  shardsScanned: number;
  jobsScanned: number;
  matched: number;
  totalJobs: number;
  descriptionsUnavailable: number;
  /** Filters used by this run (no user identifiers): which niches users search for. */
  filters: Record<string, unknown>;
}

export interface RefreshRunSummary {
  mode: 'refresh-index';
  status: 'published' | 'aborted' | 'trial' | 'slug-index-only';
  reason?: string;
  slugIndex?: Record<string, unknown>;
  index?: Record<string, unknown>;
  http: { requests: number; bytes: number };
  peakInFlight?: number;
  peakRssMb?: number;
}

export interface CompanyRunSummary {
  mode: 'companies';
  indexStatus: IndexStatus;
  indexVersion: string | null;
  indexUpdatedAt: string | null;
  indexAgeHours: number | null;
  stale: boolean;
  warning: string | null;
  jobsScanned: number;
  matchedCompanies: number;
  totalCompanies: number;
  /** Filters used by this run (no user identifiers): which niches users ask for. */
  filters: Record<string, unknown>;
}

export type RunSummary = ExtractionSummary | SearchRunSummary | CompanyRunSummary | RefreshRunSummary;

export interface ExtractionDependencies {
  source: JobSource;
  billing: BillingMeter<AtsBillingEvent>;
  pushData: (items: NormalizedJob[]) => Promise<void>;
  /** Persists the run summary (KV store `SUMMARY` in batch mode). */
  setSummary?: (summary: ExtractionSummary) => Promise<void>;
  log?: (message: string) => void;
  /** Resolver for `companyDomains`; a fresh one (per-run cache) by default. */
  resolver?: CompanyBoardResolver;
  /** Companies resolved in parallel (default 3). */
  domainConcurrency?: number;
  /** Shared job index (search mode, and domain -> board lookups for companyDomains). */
  index?: JobIndexReader;
}

export interface ActorDependencies extends ExtractionDependencies {
  /** Persists the run summary of any mode (KV store `SUMMARY`). */
  setSummary?: (summary: RunSummary) => Promise<void>;
  /** Dataset writer for company records (companies mode); defaults to pushData. */
  pushCompanies?: (items: CompanyRecord[]) => Promise<void>;
  /** Run status message shown in the Console (Actor.setStatusMessage in batch runs). */
  setStatusMessage?: (message: string) => Promise<void>;
  /** Writable index store, used only by the owner-only refresh-index mode. */
  indexStore?: IndexStore;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  cdx?: CdxClient;
}

/** Called for each batch of new, filtered jobs; returns once the batch is delivered. */
type DeliverBatch = (jobs: NormalizedJob[]) => Promise<void>;

function stampResolution(jobs: NormalizedJob[], resolution: BoardResolution): NormalizedJob[] {
  const resolvedBoard = resolution.board ? boardKey(resolution.board) : undefined;
  return jobs.map((job) => ({
    ...job,
    companyDomain: resolution.domain,
    ...(resolvedBoard ? { resolvedBoard } : {}),
  }));
}

/**
 * Shared extraction pipeline for batch runs and MCP tools: explicit boards first (one
 * filtered batch, as before), then each company domain as its own batch. A global seen-set
 * and maxItems budget apply across all batches; `deliver` is called only with non-empty batches.
 */
export async function collectJobs(
  criteria: ParsedActorInput,
  deps: Pick<ExtractionDependencies, 'source' | 'resolver' | 'domainConcurrency' | 'index'>,
  deliver: DeliverBatch,
): Promise<ExtractionSummary> {
  const fetchOptions = {
    includeDescription: criteria.includeDescription,
    maxItems: criteria.maxItems,
  };
  const seen = new Set<string>();
  let remaining = criteria.maxItems;
  let totalJobs = 0;

  const takeBatch = (candidates: NormalizedJob[]): NormalizedJob[] => {
    const fresh = candidates.filter((job) => !seen.has(job.jobId));
    const batch = filterAndDeduplicateJobs(fresh, {
      ...criteria,
      maxItems: Math.max(remaining, 0),
    });
    for (const job of batch) {
      seen.add(job.jobId);
    }
    remaining -= batch.length;
    totalJobs += batch.length;
    return batch;
  };

  let failedBoards: FailedBoard[] = [];
  if (criteria.targets.length > 0) {
    const fetched = await fetchAllBoards(deps.source, criteria.targets, fetchOptions);
    failedBoards = fetched.failedBoards;
    const batch = takeBatch(fetched.jobs);
    if (batch.length > 0) {
      await deliver(batch);
    }
  }

  const resolved: ResolvedCompany[] = [];
  const unresolved: UnresolvedCompany[] = criteria.invalidDomains.map((domain) => ({
    domain,
    reason: 'invalid domain',
    errors: [],
  }));

  const index = deps.index;
  const resolver =
    deps.resolver ??
    new CompanyBoardResolver(
      deps.source,
      undefined,
      index ? (domain) => index.lookupDomain(domain) : undefined,
    );

  // Resolve up to `concurrency` companies at a time, but commit results (budget, push, charge)
  // strictly in input order so the output does not depend on network timing.
  const concurrency = Math.max(1, deps.domainConcurrency ?? 3);
  let active = 0;
  let stopped = false;
  const waiting: Array<() => void> = [];
  const schedule = async (domain: string): Promise<BoardResolution | null> => {
    if (active >= concurrency) {
      await new Promise<void>((release) => waiting.push(release));
    }
    active += 1;
    try {
      return stopped ? null : await resolver.resolve(domain, fetchOptions);
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
  const pending = criteria.domains.map((domain) => schedule(domain));
  const skipped: string[] = [];

  for (const [index, resolutionPromise] of pending.entries()) {
    if (remaining <= 0) {
      skipped.push(criteria.domains[index] ?? '');
      stopped = true; // companies not yet probed are skipped (no requests, no charge)
      continue;
    }
    const resolution = await resolutionPromise;
    if (!resolution) {
      continue;
    }
    if (resolution.status === 'unresolved' || !resolution.board) {
      unresolved.push({
        domain: resolution.domain,
        reason: resolution.reason ?? 'unresolved',
        errors: resolution.errors,
      });
      continue;
    }
    const batch = takeBatch(stampResolution(resolution.jobs, resolution));
    resolved.push({
      domain: resolution.domain,
      board: boardKey(resolution.board),
      jobs: batch.length,
      domainMatch: resolution.domainMatch ?? false,
      ...(resolution.matchedBy ? { matchedBy: resolution.matchedBy } : {}),
      ...(resolution.reason ? { note: resolution.reason } : {}),
    });
    if (batch.length > 0) {
      await deliver(batch);
    }
  }
  // Let in-flight probes settle before returning (their results are discarded).
  await Promise.allSettled(pending);

  unresolved.sort(
    (a, b) => (a.reason === 'invalid domain' ? 1 : 0) - (b.reason === 'invalid domain' ? 1 : 0),
  );

  return { resolved, unresolved, skipped, failedBoards, totalJobs };
}

/**
 * Validates input, queries configured ATS boards and company domains, filters/deduplicates,
 * pushes normalized jobs to the dataset and charges `job-extracted` per delivered job.
 * Domain results are pushed and charged company by company, so an aborted run is only
 * billed for what already reached the dataset.
 */
export async function runJobExtraction(
  rawInput: unknown,
  deps: ExtractionDependencies,
): Promise<NormalizedJob[]> {
  const criteria = parseActorInput(rawInput);
  if (
    criteria.targets.length === 0 &&
    criteria.domains.length === 0 &&
    criteria.invalidDomains.length === 0
  ) {
    return [];
  }

  const log = deps.log ?? ((message: string) => console.log(message));
  const delivered: NormalizedJob[] = [];

  const summary = await collectJobs(criteria, deps, async (batch) => {
    await deps.pushData(batch);
    await deps.billing.charge('job-extracted', batch.length);
    delivered.push(...batch);
  });

  for (const failed of summary.failedBoards) {
    console.warn(`Failed to fetch board ${failed.board}: ${failed.error}`);
  }
  for (const company of summary.resolved) {
    log(
      `Resolved ${company.domain} -> ${company.board} (${company.jobs} jobs, ${company.domainMatch ? 'job URLs on company domain' : 'slug match only: check for namesakes'}${company.note ? `, ${company.note}` : ''})`,
    );
  }
  for (const company of summary.unresolved) {
    log(
      `Unresolved ${company.domain}: ${company.reason}${company.errors.length ? ` [${company.errors.join('; ')}]` : ''}`,
    );
  }
  if (criteria.domains.length > 0 || criteria.invalidDomains.length > 0) {
    log(
      `Company domains: ${summary.resolved.length} resolved, ${summary.unresolved.length} unresolved (not charged)` +
        (summary.skipped.length > 0
          ? `, ${summary.skipped.length} skipped because maxItems was reached (${summary.skipped.join(', ')}).`
          : '.'),
    );
  }

  if (deps.setSummary) {
    await deps.setSummary(summary);
  }

  return delivered;
}

/**
 * Search mode: queries the shared, pre-built job index (all known boards) instead of fetching
 * boards live. Charges `job-extracted` per returned job, nothing on empty results or when the
 * index is missing; every item and the summary carry the index age.
 */
export async function runIndexSearch(rawInput: unknown, deps: ActorDependencies): Promise<NormalizedJob[]> {
  const criteria = parseSearchCriteria(rawInput);
  const log = deps.log ?? ((message: string) => console.log(message));
  const now = (deps.now ?? (() => new Date()))();
  const result = deps.index
    ? await searchJobIndex(deps.index, criteria, now)
    : await searchJobIndex({ readManifest: async () => null, readShard: async function* () {}, lookupDomain: async () => null }, criteria, now);

  if (result.warning) {
    log(`WARNING: ${result.warning}`);
  }
  let items: NormalizedJob[] = [];
  let descriptionsUnavailable = 0;
  if (result.status === 'ok' && result.jobs.length > 0) {
    const materialized = await materializeIndexedJobs(result.jobs, {
      includeDescription: criteria.includeDescription,
      indexUpdatedAt: result.indexUpdatedAt ?? '',
      source: deps.source,
    });
    items = materialized.items;
    descriptionsUnavailable = materialized.descriptionsUnavailable;
    await deps.pushData(items);
    await deps.billing.charge('job-extracted', items.length);
  }
  log(
    `Index search: ${items.length} jobs returned (${result.matched} matched, ${result.jobsScanned} scanned in ${result.shardsScanned} shards); index ${result.indexVersion ?? 'missing'}, updated ${result.indexUpdatedAt ?? 'never'}${result.indexAgeHours !== undefined ? ` (${result.indexAgeHours} h ago)` : ''}.`,
  );

  if (deps.setSummary) {
    await deps.setSummary({
      mode: 'search',
      indexStatus: result.status,
      indexVersion: result.indexVersion ?? null,
      indexUpdatedAt: result.indexUpdatedAt ?? null,
      indexAgeHours: result.indexAgeHours ?? null,
      stale: result.stale,
      warning: result.warning ?? null,
      shardsScanned: result.shardsScanned,
      jobsScanned: result.jobsScanned,
      matched: result.matched,
      totalJobs: items.length,
      descriptionsUnavailable,
      filters: describeFilters(criteria),
    });
  }
  return items;
}

/**
 * Companies mode: one record per board of the shared index (companies hiring now), with open jobs
 * by department and seniority and jobs first seen in the last 7/30 days. Charges `company-record`
 * per returned company; nothing on empty results or when the index is missing or unavailable.
 */
export async function runCompanySearch(rawInput: unknown, deps: ActorDependencies): Promise<CompanyRecord[]> {
  const criteria = parseCompanyCriteria(rawInput);
  const log = deps.log ?? ((message: string) => console.log(message));
  const now = (deps.now ?? (() => new Date()))();
  const index: JobIndexReader = deps.index ?? {
    readManifest: async () => null,
    readShard: async function* () {},
    lookupDomain: async () => null,
  };
  const result = await searchHiringCompanies(index, criteria, now);
  if (result.warning) {
    log(`WARNING: ${result.warning}`);
  }
  const items = result.status === 'ok' ? result.companies : [];
  if (items.length > 0) {
    await (deps.pushCompanies ?? ((records: CompanyRecord[]) => deps.pushData(records as unknown as NormalizedJob[])))(items);
    await deps.billing.charge('company-record', items.length);
  }
  log(
    `Companies: ${items.length} returned (${result.matched} matched, ${result.jobsScanned} jobs scanned); index ${result.indexVersion ?? result.status}, updated ${result.indexUpdatedAt ?? 'never'}.`,
  );
  if (deps.setSummary) {
    await deps.setSummary({
      mode: 'companies',
      indexStatus: result.status,
      indexVersion: result.indexVersion ?? null,
      indexUpdatedAt: result.indexUpdatedAt ?? null,
      indexAgeHours: result.indexAgeHours ?? null,
      stale: result.stale,
      warning: result.warning ?? null,
      jobsScanned: result.jobsScanned,
      matchedCompanies: result.matched,
      totalCompanies: items.length,
      filters: describeFilters(criteria),
    });
  }
  return items;
}

/**
 * Owner-only refresh: optionally rebuilds the slug directory from Common Crawl, then re-fetches
 * every board and publishes a new index generation. Never charges anything.
 */
export async function runIndexRefresh(rawInput: unknown, deps: ActorDependencies): Promise<void> {
  const input = RefreshInputSchema.parse(rawInput ?? {});
  assertRefreshAuthorized(input.refreshToken, (deps.env ?? process.env).INDEX_REFRESH_TOKEN);
  const store = deps.indexStore;
  if (!store) {
    throw new Error('refresh-index needs a writable index store.');
  }
  const log = deps.log ?? ((message: string) => console.log(message));
  const now = deps.now ?? (() => new Date());
  const trafficStart = { ...httpTraffic };
  const summary: RefreshRunSummary = { mode: 'refresh-index', status: 'slug-index-only', http: { requests: 0, bytes: 0 } };

  if (input.discoverSlugs || !(await readSlugIndex(store))) {
    const cdx = deps.cdx ?? new CdxClient({ log });
    const slugIndex = await buildSlugIndex(cdx, {
      collections: input.cdxCollections,
      seeds: input.seedBoards,
      ...(input.maxCdxPagesPerQuery !== undefined ? { maxPagesPerQuery: input.maxCdxPagesPerQuery } : {}),
      now,
      log,
    });
    await writeSlugIndex(store, slugIndex);
    summary.slugIndex = {
      version: slugIndex.version,
      collections: slugIndex.collections,
      boards: slugIndex.boards.length,
      counts: slugIndex.counts,
      urlsSeen: slugIndex.urlsSeen,
      failedPages: slugIndex.failedPages,
      cdxRequests: cdx.requests,
      cdxBytes: cdx.bytes,
    };
    log(`Slug index ${slugIndex.version}: ${slugIndex.boards.length} boards ${JSON.stringify(slugIndex.counts)}`);
  }

  const directory = input.skipJobRefresh ? null : await readSlugIndex(store);
  if (!input.skipJobRefresh && (!directory || directory.boards.length === 0)) {
    // Nothing to crawl is a deliberate refusal, not a crash: the run ends normally and says so.
    summary.status = 'aborted';
    summary.reason = 'the board directory (SLUG_INDEX) has no boards: nothing to refresh, previous index kept';
    log(`refresh aborted: ${summary.reason}`);
  } else if (!input.skipJobRefresh) {
    const report = await refreshJobIndex(store, deps.source, {
      concurrency: input.refreshConcurrency,
      perProviderConcurrency: input.refreshPerProviderConcurrency,
      providers: input.refreshProviders,
      ...(input.refreshSampleSize !== undefined ? { sampleSize: input.refreshSampleSize } : {}),
      now,
      log,
    });
    const { shards, failedBoards, ...rest } = report.manifest;
    summary.status = report.status;
    if (report.reason) summary.reason = report.reason;
    summary.index = {
      ...rest,
      shardBytes: shards.reduce((sum, shard) => sum + shard.bytes, 0),
      failedBoardsSample: failedBoards.slice(0, 50),
    };
    summary.peakInFlight = report.peakInFlight;
    summary.peakRssMb = report.peakRssMb;
  }

  summary.http = {
    requests: httpTraffic.requests - trafficStart.requests,
    bytes: httpTraffic.bytes - trafficStart.bytes,
  };
  if (deps.setSummary) {
    await deps.setSummary(summary);
  }
  if (deps.setStatusMessage) {
    await deps.setStatusMessage(refreshStatusMessage(summary));
  }
}

/**
 * One-line outcome of a refresh for the Console status message. A refresh that refused to
 * publish (too many failures, empty directory) still ends SUCCEEDED: the reason is here and in
 * the SUMMARY record, and the previous index stays live.
 */
export function refreshStatusMessage(summary: RefreshRunSummary): string {
  const index = summary.index ?? {};
  const jobs = typeof index.jobsTotal === 'number' ? index.jobsTotal : 0;
  const boards = typeof index.boardsTotal === 'number' ? index.boardsTotal : 0;
  const limited = Array.isArray(index.rateLimitedProviders) ? (index.rateLimitedProviders as string[]) : [];
  const suspended = limited.length > 0 ? `; suspended after HTTP 429: ${limited.join(', ')}` : '';
  switch (summary.status) {
    case 'published':
      return `Index ${String(index.version)} published: ${jobs} jobs from ${boards} boards${suspended}.`;
    case 'aborted':
      return `Index not published (previous index kept): ${summary.reason ?? 'refresh refused'}.`;
    case 'trial':
      return `Trial refresh measured on ${boards} boards (${jobs} jobs); live index untouched${suspended}.`;
    case 'slug-index-only':
      return 'Board directory rebuilt; jobs not refreshed (skipJobRefresh).';
  }
}

/** Dispatches on `mode`: `boards` (default, v0 behaviour), `search`, `companies`, `refresh-index`. */
export async function runActor(
  rawInput: unknown,
  deps: ActorDependencies,
): Promise<NormalizedJob[] | CompanyRecord[]> {
  switch (parseRunMode(rawInput)) {
    case 'search':
      return runIndexSearch(rawInput, deps);
    case 'companies':
      return runCompanySearch(rawInput, deps);
    case 'refresh-index':
      await runIndexRefresh(rawInput, deps);
      return [];
    case 'boards':
      return runJobExtraction(rawInput, deps);
  }
}

/**
 * Runs the standard batch Apify Actor extraction mode.
 */
export async function runActorBatch(
  source: JobSource,
  billing: BillingMeter<AtsBillingEvent>,
): Promise<void> {
  const input = await Actor.getInput();
  const mode = parseRunMode(input);
  const deps: ActorDependencies = {
    source,
    billing,
    pushData: async (items) => {
      await Actor.pushData(items);
    },
    pushCompanies: async (items) => {
      await Actor.pushData(items);
    },
    setSummary: async (summary) => {
      await Actor.setValue('SUMMARY', summary);
    },
    setStatusMessage: async (message) => {
      await Actor.setStatusMessage(message);
    },
  };

  if (mode === 'refresh-index') {
    // Check the owner token before touching (or creating) any store.
    assertRefreshAuthorized(
      (input as { refreshToken?: string } | null)?.refreshToken,
      process.env.INDEX_REFRESH_TOKEN,
    );
    deps.indexStore = await openApifyIndexStore({ writable: true });
    // Owner-side crawl: no user waits on it, so allow slow pages (Lever can take 20 s per page).
    deps.source = new AtsHttpClient({ timeoutMs: 30_000 });
  } else {
    const domains = (input as { companyDomains?: unknown[] } | null)?.companyDomains;
    if (mode === 'search' || mode === 'companies' || (Array.isArray(domains) && domains.length > 0)) {
      deps.index = new KvJobIndex(await openApifyIndexStore());
    }
  }
  await runActor(input, deps);
}
