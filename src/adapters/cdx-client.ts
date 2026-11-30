import { parseBoardTarget } from '../domain/job-schema.js';
import {
  CDX_QUERIES,
  SlugIndexAccumulator,
  parseCdxLines,
  type CdxQuery,
  type SlugIndex,
} from '../domain/slug-discovery.js';
import { fetchTextWithRetry, HttpStatusError } from '../shared/http-client.js';

// 400 included: under load index.commoncrawl.org answers valid queries with a sporadic 400.
const RETRYABLE = new Set([400, 429, 500, 502, 503, 504]);

export interface CdxClientOptions {
  baseUrl?: string;
  /** Attempts per request, including the first (default 6). */
  maxRetries?: number;
  /** Exponential backoff base: waits base, 2x, 4x... (default 2 s). */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Pause between two successful requests, to stay polite with the shared CDX server (1 s). */
  politeDelayMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

/**
 * Sequential client for the Common Crawl CDX index server (index.commoncrawl.org): one request
 * at a time, a polite pause between requests, exponential backoff on 429/5xx and network
 * errors, Retry-After honoured. The server is shared and often answers 502/504 under load.
 */
export class CdxClient {
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly politeDelayMs: number;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  requests = 0;
  bytes = 0;

  constructor(options: CdxClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? 'https://index.commoncrawl.org';
    this.maxRetries = options.maxRetries ?? 6;
    this.baseDelayMs = options.baseDelayMs ?? 2000;
    this.maxDelayMs = options.maxDelayMs ?? 60_000;
    this.politeDelayMs = options.politeDelayMs ?? 1000;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.log = options.log ?? (() => undefined);
  }

  async latestCollection(): Promise<string> {
    const body = await this.get(`${this.baseUrl}/collinfo.json`);
    const collections = JSON.parse(body) as Array<{ id?: string }>;
    const id = collections[0]?.id;
    if (!id) {
      throw new Error('Common Crawl collinfo.json lists no collection');
    }
    return id;
  }

  async numPages(collection: string, pattern: string): Promise<number> {
    const body = await this.get(this.queryUrl(collection, pattern, { showNumPages: 'true' }));
    const parsed = JSON.parse(body) as { pages?: number };
    return typeof parsed.pages === 'number' ? parsed.pages : 0;
  }

  async fetchPage(collection: string, pattern: string, page: number): Promise<string[]> {
    const body = await this.get(this.queryUrl(collection, pattern, { fl: 'url', page: String(page) }));
    return parseCdxLines(body);
  }

  private queryUrl(collection: string, pattern: string, extra: Record<string, string>): string {
    const params = new URLSearchParams({ url: pattern, output: 'json', ...extra });
    return `${this.baseUrl}/${collection}-index?${params.toString()}`;
  }

  private async get(url: string): Promise<string> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
      this.requests += 1;
      try {
        const body = await fetchTextWithRetry(url, { maxRetries: 1, timeoutMs: this.timeoutMs });
        this.bytes += body.length;
        if (this.politeDelayMs > 0) await this.sleep(this.politeDelayMs);
        return body;
      } catch (err) {
        lastError = err;
        if (err instanceof HttpStatusError && !RETRYABLE.has(err.statusCode)) {
          throw err;
        }
        if (attempt === this.maxRetries) {
          break;
        }
        let wait = Math.min(this.baseDelayMs * 2 ** (attempt - 1), this.maxDelayMs);
        if (err instanceof HttpStatusError && err.retryAfterMs !== null) {
          wait = Math.max(wait, Math.min(err.retryAfterMs, this.maxDelayMs * 2));
        }
        this.log(
          `CDX ${err instanceof Error ? err.message : String(err)}; retry ${attempt}/${this.maxRetries - 1} in ${wait} ms`,
        );
        await this.sleep(wait);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`CDX request failed: ${url}`);
  }
}

export interface BuildSlugIndexOptions {
  /**
   * Collection ids (`CC-MAIN-2026-47`); `latest` resolves to the newest one. `ID:lever,ashby`
   * reads only those providers from that collection (e.g. an older crawl for ATS that now
   * block CCBot, like Lever).
   */
  collections: string[];
  queries?: readonly CdxQuery[];
  /** Extra boards (`provider:slug` or ATS URLs) merged into the index, e.g. owner seeds. */
  seeds?: string[];
  /** Stop after this many pages per query (measurement/debug). */
  maxPagesPerQuery?: number;
  now?: () => Date;
  log?: (message: string) => void;
}

/**
 * Builds the board directory from Common Crawl: for every collection and URL pattern, reads
 * all CDX pages one at a time, extracts and dedupes board slugs. Pages that still fail after
 * the retries are listed in `failedPages` instead of failing the whole build.
 */
export async function buildSlugIndex(
  client: CdxClient,
  options: BuildSlugIndexOptions,
): Promise<SlugIndex> {
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const queries = options.queries ?? CDX_QUERIES;
  const acc = new SlugIndexAccumulator();
  const failedPages: string[] = [];
  const collections: string[] = [];

  for (const requested of options.collections) {
    // `CC-MAIN-2025-05:lever,ashby` limits an (older) collection to some providers.
    const [rawId = '', providerList] = requested.split(':');
    const collection = rawId === 'latest' ? await client.latestCollection() : rawId;
    const only = providerList ? new Set(providerList.split(',').map((p) => p.trim())) : null;
    const label = only ? `${collection}:${[...only].join(',')}` : collection;
    if (collections.includes(label)) continue;
    collections.push(label);

    for (const query of queries) {
      if (only && !only.has(query.provider)) continue;
      let pages: number;
      try {
        pages = await client.numPages(collection, query.pattern);
      } catch (err) {
        failedPages.push(`${collection} ${query.pattern} all pages`);
        log(`CDX ${collection} ${query.pattern}: page count failed (${String(err)})`);
        continue;
      }
      const limit = Math.min(pages, options.maxPagesPerQuery ?? pages);
      const before = acc.size;
      for (let page = 0; page < limit; page += 1) {
        try {
          for (const url of await client.fetchPage(collection, query.pattern, page)) {
            acc.addUrl(url);
          }
        } catch (err) {
          failedPages.push(`${collection} ${query.pattern} page ${page}`);
          log(`CDX ${collection} ${query.pattern} page ${page} failed (${String(err)})`);
        }
      }
      log(`CDX ${collection} ${query.pattern}: ${limit} pages, +${acc.size - before} boards`);
    }
  }

  for (const seed of options.seeds ?? []) {
    try {
      acc.addBoard(parseBoardTarget(seed));
    } catch {
      log(`Ignoring invalid seed board "${seed}"`);
    }
  }

  return acc.toIndex({ createdAt: now().toISOString(), collections, failedPages });
}
