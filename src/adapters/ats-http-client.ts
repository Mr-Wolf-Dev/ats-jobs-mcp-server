import {
  parseAshbyResponse,
  parseGreenhouseResponse,
  parseLeverResponse,
  parseSmartRecruitersResponse,
} from '../domain/ats-parsers.js';
import {
  parsePersonioXml,
  parseRecruiteeResponse,
  parseTeamtailorRss,
  parseWorkableResponse,
} from '../domain/ats-parsers-extra.js';
import {
  isValidSlug,
  SUBDOMAIN_PROVIDERS,
  type BoardTarget,
  type NormalizedJob,
} from '../domain/job-schema.js';
import { isPathAllowedByRobots } from '../domain/robots.js';
import {
  RobotsDisallowedError,
  type FetchBoardOptions,
  type JobSource,
} from '../ports/job-source.js';
import { fetchJsonWithRetry, fetchTextWithRetry, HttpStatusError } from '../shared/http-client.js';

export interface AtsHttpClientOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  smartRecruitersPageSize?: number;
  teamtailorPageSize?: number;
  /** Lever page size (`limit`/`skip`): some boards answer 35 MB in one unpaginated response. */
  leverPageSize?: number;
  /** Per-request timeout in milliseconds (default 15 s). */
  timeoutMs?: number;
}

export interface FailedBoard {
  board: string;
  error: string;
}

/**
 * HTTP-only ATS client querying public job-board feeds: JSON APIs for Greenhouse, Lever,
 * Ashby, SmartRecruiters, Workable and Recruitee, XML/RSS for Personio and Teamtailor.
 * For the feed-style providers the host's robots.txt is read once per run and honoured.
 */
export class AtsHttpClient implements JobSource {
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly smartRecruitersPageSize: number;
  private readonly teamtailorPageSize: number;
  private readonly leverPageSize: number;
  private readonly timeoutMs: number;
  private readonly robotsCache = new Map<string, Promise<string>>();

  constructor(options: AtsHttpClientOptions = {}) {
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 500;
    this.smartRecruitersPageSize = options.smartRecruitersPageSize ?? 100;
    this.teamtailorPageSize = options.teamtailorPageSize ?? 100;
    this.leverPageSize = options.leverPageSize ?? 100;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async fetchBoardJobs(target: BoardTarget, options: FetchBoardOptions): Promise<NormalizedJob[]> {
    if (
      SUBDOMAIN_PROVIDERS.has(target.provider) &&
      !isValidSlug(target.provider, target.companySlug)
    ) {
      throw new Error(
        `Invalid ${target.provider} slug "${target.companySlug}" (must be a hostname label).`,
      );
    }

    const slug = encodeURIComponent(target.companySlug);
    const reqOptions = {
      maxRetries: this.maxRetries,
      retryDelayMs: this.retryDelayMs,
      timeoutMs: this.timeoutMs,
    };

    switch (target.provider) {
      case 'greenhouse': {
        const query = options.includeDescription ? '?content=true' : '';
        const url = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs${query}`;
        const payload = await fetchJsonWithRetry(url, reqOptions);
        return parseGreenhouseResponse(payload, target.companySlug, options.includeDescription);
      }

      case 'lever': {
        const collected: NormalizedJob[] = [];
        for (let skip = 0; collected.length < options.maxItems; skip += this.leverPageSize) {
          const url = `https://api.lever.co/v0/postings/${slug}?mode=json&limit=${this.leverPageSize}&skip=${skip}`;
          const payload = await fetchJsonWithRetry(url, reqOptions);
          const page = parseLeverResponse(payload, target.companySlug, options.includeDescription);
          collected.push(...page);
          if (!Array.isArray(payload) || payload.length < this.leverPageSize) break;
        }
        return collected.slice(0, options.maxItems);
      }

      case 'ashby': {
        const url = `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`;
        const payload = await fetchJsonWithRetry(url, reqOptions);
        return parseAshbyResponse(payload, target.companySlug, options.includeDescription);
      }

      case 'smartrecruiters': {
        return this.fetchSmartRecruitersPaginated(target.companySlug, options);
      }

      case 'workable': {
        const query = options.includeDescription ? '?details=true' : '';
        const url = `https://apply.workable.com/api/v1/widget/accounts/${slug}${query}`;
        await this.assertRobotsAllowed(url);
        const payload = await fetchJsonWithRetry(url, reqOptions);
        return parseWorkableResponse(payload, target.companySlug, options.includeDescription);
      }

      case 'recruitee': {
        const url = `https://${target.companySlug}.recruitee.com/api/offers/`;
        await this.assertRobotsAllowed(url);
        const payload = await fetchJsonWithRetry(url, reqOptions);
        return parseRecruiteeResponse(payload, target.companySlug, options.includeDescription);
      }

      case 'personio': {
        // `language=en` is ~3x smaller but drops untranslated descriptions: use it only for lists.
        const query = options.includeDescription ? '' : '?language=en';
        const url = `https://${target.companySlug}.jobs.personio.de/xml${query}`;
        await this.assertRobotsAllowed(url);
        const xml = await fetchTextWithRetry(url, reqOptions);
        return parsePersonioXml(xml, target.companySlug, options.includeDescription).slice(
          0,
          options.maxItems,
        );
      }

      case 'teamtailor': {
        return this.fetchTeamtailorPaginated(target.companySlug, options);
      }
    }
  }

  /**
   * Reads `<origin>/robots.txt` once per host (following redirects to custom career domains)
   * and throws RobotsDisallowedError when the feed path is not allowed for `*`.
   * A 4xx robots.txt means "no restrictions"; an unreachable one (5xx, network) means
   * "disallow everything", as RFC 9309 prescribes.
   */
  private async assertRobotsAllowed(url: string): Promise<void> {
    const parsed = new URL(url);
    let robots = this.robotsCache.get(parsed.origin);
    if (!robots) {
      robots = fetchTextWithRetry(`${parsed.origin}/robots.txt`, {
        maxRetries: 2,
        retryDelayMs: this.retryDelayMs,
        timeoutMs: Math.min(this.timeoutMs, 10_000),
      }).catch((err: unknown) => {
        if (err instanceof HttpStatusError && err.statusCode >= 400 && err.statusCode < 500) {
          return '';
        }
        return 'User-agent: *\nDisallow: /\n';
      });
      this.robotsCache.set(parsed.origin, robots);
    }

    if (!isPathAllowedByRobots(await robots, `${parsed.pathname}${parsed.search}`)) {
      throw new RobotsDisallowedError(url);
    }
  }

  private async fetchTeamtailorPaginated(
    companySlug: string,
    options: FetchBoardOptions,
  ): Promise<NormalizedJob[]> {
    const collected: NormalizedJob[] = [];
    const pageSize = this.teamtailorPageSize;
    let offset = 0;

    while (collected.length < options.maxItems) {
      const url = `https://${companySlug}.teamtailor.com/jobs.rss?per_page=${pageSize}&offset=${offset}`;
      await this.assertRobotsAllowed(url);
      const xml = await fetchTextWithRetry(url, {
        maxRetries: this.maxRetries,
        retryDelayMs: this.retryDelayMs,
        timeoutMs: this.timeoutMs,
      });
      const pageJobs = parseTeamtailorRss(xml, companySlug, options.includeDescription);
      collected.push(...pageJobs);
      offset += pageSize;
      if (pageJobs.length < pageSize) {
        break;
      }
    }

    return collected.slice(0, options.maxItems);
  }

  private async fetchSmartRecruitersPaginated(
    companySlug: string,
    options: FetchBoardOptions,
  ): Promise<NormalizedJob[]> {
    const slug = encodeURIComponent(companySlug);
    const collected: NormalizedJob[] = [];
    let offset = 0;

    while (collected.length < options.maxItems) {
      const limit = Math.min(this.smartRecruitersPageSize, options.maxItems - collected.length);
      const url = `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=${limit}&offset=${offset}`;
      const payload = (await fetchJsonWithRetry<{ totalFound?: number }>(url, {
        maxRetries: this.maxRetries,
        retryDelayMs: this.retryDelayMs,
        timeoutMs: this.timeoutMs,
      })) as { totalFound?: number };

      const pageJobs = parseSmartRecruitersResponse(payload, companySlug);
      if (pageJobs.length === 0) {
        break;
      }

      collected.push(...pageJobs);
      offset += pageJobs.length;

      const totalFound = payload.totalFound ?? collected.length;
      if (offset >= totalFound || pageJobs.length < limit) {
        break;
      }
    }

    return collected.slice(0, options.maxItems);
  }
}

/**
 * Fetches multiple ATS boards while isolating per-board errors so one 404 does not abort others.
 */
export async function fetchAllBoards(
  source: JobSource,
  targets: BoardTarget[],
  options: FetchBoardOptions,
): Promise<{ jobs: NormalizedJob[]; failedBoards: FailedBoard[] }> {
  const jobs: NormalizedJob[] = [];
  const failedBoards: FailedBoard[] = [];

  for (const target of targets) {
    try {
      const boardJobs = await source.fetchBoardJobs(target, options);
      jobs.push(...boardJobs);
    } catch (err) {
      failedBoards.push({
        board: `${target.provider}:${target.companySlug}`,
        error: err instanceof Error ? err.message : 'Unknown ATS fetch error',
      });
    }
  }

  return { jobs, failedBoards };
}
