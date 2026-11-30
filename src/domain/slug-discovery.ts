import { isValidSlug, type AtsProvider, type BoardTarget } from './job-schema.js';

/** One Common Crawl CDX URL pattern that lists public board pages of an ATS. */
export interface CdxQuery {
  provider: AtsProvider;
  /** CDX `url=` pattern (`host/*` for path slugs, `*.host` for subdomain slugs). */
  pattern: string;
}

export const CDX_QUERIES: readonly CdxQuery[] = [
  { provider: 'greenhouse', pattern: 'boards.greenhouse.io/*' },
  { provider: 'greenhouse', pattern: 'job-boards.greenhouse.io/*' },
  { provider: 'lever', pattern: 'jobs.lever.co/*' },
  { provider: 'ashby', pattern: 'jobs.ashbyhq.com/*' },
  { provider: 'workable', pattern: 'apply.workable.com/*' },
  { provider: 'recruitee', pattern: '*.recruitee.com' },
  { provider: 'personio', pattern: '*.jobs.personio.de' },
  { provider: 'personio', pattern: '*.jobs.personio.com' },
  { provider: 'teamtailor', pattern: '*.teamtailor.com' },
  { provider: 'smartrecruiters', pattern: 'jobs.smartrecruiters.com/*' },
  { provider: 'smartrecruiters', pattern: 'careers.smartrecruiters.com/*' },
];

/** First path segments (or subdomain labels) that are ATS pages, not company boards. */
const RESERVED = new Set([
  '',
  'api',
  'app',
  'apply',
  'assets',
  'b',
  'blog',
  'careers',
  'cdn',
  'docs',
  'embed',
  'en',
  'help',
  'j',
  'jobs',
  'login',
  'meeting',
  'ni',
  'oneclick-ui',
  'partner',
  'partners',
  'signup',
  'sr-jobs',
  'static',
  'status',
  'support',
  'v0',
  'v1',
  'www',
]);

const FILE_LIKE = /\.(?:txt|xml|ico|png|jpe?g|gif|svg|js|css|json|php|html?)$/i;

const PATH_HOSTS: Record<string, AtsProvider> = {
  'boards.greenhouse.io': 'greenhouse',
  'job-boards.greenhouse.io': 'greenhouse',
  'jobs.lever.co': 'lever',
  'jobs.ashbyhq.com': 'ashby',
  'apply.workable.com': 'workable',
  'jobs.smartrecruiters.com': 'smartrecruiters',
  'careers.smartrecruiters.com': 'smartrecruiters',
};

const SUBDOMAIN_SUFFIXES: Array<{ suffix: string; provider: AtsProvider }> = [
  { suffix: '.recruitee.com', provider: 'recruitee' },
  { suffix: '.jobs.personio.de', provider: 'personio' },
  { suffix: '.jobs.personio.com', provider: 'personio' },
  { suffix: '.teamtailor.com', provider: 'teamtailor' },
];

function acceptSlug(provider: AtsProvider, slug: string | undefined): BoardTarget | null {
  if (!slug || RESERVED.has(slug.toLowerCase()) || FILE_LIKE.test(slug)) {
    return null;
  }
  return isValidSlug(provider, slug) ? { provider, companySlug: slug } : null;
}

/**
 * Maps a crawled ATS URL (from Common Crawl or a seed list) to the company board it belongs to.
 * Returns null for ATS system pages (robots.txt, login, API, job-only links without a board).
 */
export function boardFromCrawledUrl(rawUrl: string): BoardTarget | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();

  const pathProvider = PATH_HOSTS[host];
  if (pathProvider) {
    const segments = url.pathname.split('/');
    let first = segments[1] ?? '';
    try {
      first = decodeURIComponent(first);
    } catch {
      return null;
    }
    if (pathProvider === 'greenhouse' && first === 'embed') {
      return acceptSlug('greenhouse', url.searchParams.get('for') ?? undefined);
    }
    return acceptSlug(pathProvider, first);
  }

  for (const { suffix, provider } of SUBDOMAIN_SUFFIXES) {
    if (host.endsWith(suffix)) {
      const label = host.slice(0, -suffix.length);
      // Only `<slug>.<ats-host>`: deeper hosts (`x.na.teamtailor.com`) are regional/system hosts.
      return label.includes('.') ? null : acceptSlug(provider, label);
    }
  }
  return null;
}

/**
 * Extracts the `url` field of each CDX `output=json` line, skipping malformed lines
 * (the CDX server sometimes interleaves HTML error bodies).
 */
export function parseCdxLines(body: string): string[] {
  const urls: string[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as { url?: unknown };
      if (typeof parsed.url === 'string') {
        urls.push(parsed.url);
      }
    } catch {
      // ignore broken line
    }
  }
  return urls;
}

export interface SlugIndexEntry {
  provider: AtsProvider;
  slug: string;
  /** Number of crawled URLs that pointed at this board (0 for seeds). */
  hits: number;
  /** Company domain when known (seed, or learned from job URLs during a refresh). */
  domain?: string;
  companyName?: string;
}

export interface SlugIndex {
  /** Version stamp (`YYYYMMDDTHHMMSSZ`) of this slug directory. */
  version: string;
  createdAt: string;
  collections: string[];
  /** CDX pages that still failed after retries (`collection pattern page`). */
  failedPages: string[];
  urlsSeen: number;
  counts: Record<AtsProvider, number>;
  boards: SlugIndexEntry[];
}

const ALL_PROVIDERS: readonly AtsProvider[] = [
  'greenhouse',
  'lever',
  'ashby',
  'smartrecruiters',
  'workable',
  'recruitee',
  'personio',
  'teamtailor',
];

/** `YYYYMMDDTHHMMSSZ` UTC stamp, safe as part of an Apify key-value store key. */
export function versionStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Collects crawled URLs into a deduplicated board directory. Keys are case-insensitive
 * (`provider:slug` lowercased); the first-seen casing is kept because some ATS APIs are
 * case-sensitive in practice (SmartRecruiters company identifiers).
 */
export class SlugIndexAccumulator {
  private readonly boards = new Map<string, SlugIndexEntry>();
  private urlsSeen = 0;

  addUrl(url: string): void {
    this.urlsSeen += 1;
    const board = boardFromCrawledUrl(url);
    if (board) {
      this.addBoard(board, {}, 1);
    }
  }

  addBoard(
    board: BoardTarget,
    extra: { domain?: string; companyName?: string } = {},
    hits = 0,
  ): void {
    const key = `${board.provider}:${board.companySlug.toLowerCase()}`;
    const existing = this.boards.get(key);
    if (existing) {
      existing.hits += hits;
      if (extra.domain && !existing.domain) existing.domain = extra.domain;
      if (extra.companyName && !existing.companyName) existing.companyName = extra.companyName;
      return;
    }
    this.boards.set(key, {
      provider: board.provider,
      slug: board.companySlug,
      hits,
      ...(extra.domain ? { domain: extra.domain } : {}),
      ...(extra.companyName ? { companyName: extra.companyName } : {}),
    });
  }

  get size(): number {
    return this.boards.size;
  }

  toIndex(meta: { createdAt: string; collections: string[]; failedPages: string[] }): SlugIndex {
    const boards = [...this.boards.values()].sort((a, b) =>
      a.provider === b.provider
        ? a.slug.toLowerCase().localeCompare(b.slug.toLowerCase())
        : a.provider.localeCompare(b.provider),
    );
    const counts = Object.fromEntries(ALL_PROVIDERS.map((p) => [p, 0])) as Record<
      AtsProvider,
      number
    >;
    for (const board of boards) {
      counts[board.provider] += 1;
    }
    return {
      version: versionStamp(new Date(meta.createdAt)),
      createdAt: meta.createdAt,
      collections: meta.collections,
      failedPages: meta.failedPages,
      urlsSeen: this.urlsSeen,
      counts,
      boards,
    };
  }
}
