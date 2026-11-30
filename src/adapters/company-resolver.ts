import {
  RESOLUTION_ORDER,
  candidateSlugs,
  normalizeCompanyDomain,
  registrableDomain,
} from '../domain/company-domain.js';
import type { AtsProvider, BoardTarget, NormalizedJob } from '../domain/job-schema.js';
import type { FetchBoardOptions, JobSource } from '../ports/job-source.js';
import { HttpStatusError } from '../shared/http-client.js';

export interface BoardResolution {
  /** Normalized domain (or the raw input when it is not a valid domain). */
  domain: string;
  status: 'resolved' | 'unresolved';
  /** Matched board; absent when unresolved. */
  board?: BoardTarget;
  /** Jobs fetched from the matched board (unfiltered). */
  jobs: NormalizedJob[];
  /** Number of board probes (HTTP fetches through the JobSource). */
  attempts: number;
  reason?: string;
  /** Non-404 problems met while probing (timeouts, 5xx, robots refusals). */
  errors: string[];
  /**
   * True when a job URL of the matched board is hosted on the company domain (e.g. Recruitee
   * `careers.bunq.com`, Teamtailor `careers.oatly.com`): evidence that the slug belongs to that
   * company and is not a namesake. False means "slug match only".
   */
  domainMatch?: boolean;
  /** `index`: board taken from the job index domain map; `slug-guess`: v0 probing. */
  matchedBy?: 'index' | 'slug-guess';
}

/** Domain -> board lookup backed by the job index (null when the domain is unknown). */
export type DomainBoardLookup = (domain: string) => Promise<BoardTarget | null>;

function hostMatchesDomain(url: string | null, domain: string): boolean {
  if (!url) {
    return false;
  }
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

function jobsMatchDomain(jobs: NormalizedJob[], domain: string): boolean {
  return jobs.some(
    (job) => hostMatchesDomain(job.jobUrl, domain) || hostMatchesDomain(job.applyUrl, domain),
  );
}

/** Providers where an unknown slug still answers 200 with an empty list. */
const EMPTY_MEANS_UNKNOWN: ReadonlySet<AtsProvider> = new Set<AtsProvider>(['smartrecruiters']);

function isNotFound(err: unknown): boolean {
  return err instanceof HttpStatusError && (err.statusCode === 404 || err.statusCode === 410);
}

/**
 * Resolves company domains to a public ATS board by guessing slugs from the domain and
 * probing every supported ATS in RESOLUTION_ORDER. The first board with open jobs wins; when
 * none has open jobs, the first existing empty board is reported. Results are cached per
 * instance, so one resolver per run gives a per-run cache.
 */
export class CompanyBoardResolver {
  private readonly cache = new Map<string, Promise<BoardResolution>>();

  constructor(
    private readonly source: JobSource,
    private readonly order: readonly AtsProvider[] = RESOLUTION_ORDER,
    private readonly lookup?: DomainBoardLookup,
  ) {}

  resolve(rawDomain: string, options: FetchBoardOptions): Promise<BoardResolution> {
    const domain = normalizeCompanyDomain(rawDomain);
    if (domain === null) {
      return Promise.resolve({
        domain: rawDomain,
        status: 'unresolved',
        jobs: [],
        attempts: 0,
        reason: 'invalid domain',
        errors: [],
      });
    }

    const key = `${domain}|${options.includeDescription ? 'd' : '-'}`;
    let pending = this.cache.get(key);
    if (!pending) {
      pending = this.probe(domain, options);
      this.cache.set(key, pending);
    }
    return pending;
  }

  private async probe(domain: string, options: FetchBoardOptions): Promise<BoardResolution> {
    const errors: string[] = [];
    let attempts = 0;
    let firstEmpty: BoardTarget | undefined;

    // 1. The index knows which board publishes jobs on this domain: no namesakes, one request.
    let indexed: BoardTarget | null = null;
    if (this.lookup) {
      try {
        // The domain map is keyed by registrable domain: `careers.bunq.com` -> `bunq.com`.
        indexed = await this.lookup(domain);
        const registrable = registrableDomain(domain);
        if (!indexed && registrable && registrable !== domain) {
          indexed = await this.lookup(registrable);
        }
      } catch (err) {
        errors.push(`index lookup: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (indexed) {
      attempts += 1;
      try {
        const jobs = await this.source.fetchBoardJobs(indexed, options);
        return {
          domain,
          status: 'resolved',
          board: indexed,
          jobs,
          attempts,
          errors,
          domainMatch: true,
          matchedBy: 'index',
          ...(jobs.length === 0 ? { reason: 'board found but it has no open jobs' } : {}),
        };
      } catch (err) {
        if (!isNotFound(err)) {
          errors.push(`${boardKey(indexed)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    for (const slug of candidateSlugs(domain)) {
      for (const provider of this.order) {
        const board: BoardTarget = { provider, companySlug: slug };
        attempts += 1;
        try {
          const jobs = await this.source.fetchBoardJobs(board, options);
          if (jobs.length > 0) {
            return {
              domain,
              status: 'resolved',
              board,
              jobs,
              attempts,
              errors,
              domainMatch: jobsMatchDomain(jobs, domain),
              matchedBy: 'slug-guess',
            };
          }
          if (!firstEmpty && !EMPTY_MEANS_UNKNOWN.has(provider)) {
            firstEmpty = board;
          }
        } catch (err) {
          if (isNotFound(err)) {
            continue;
          }
          const message = err instanceof Error ? err.message : String(err);
          errors.push(`${provider}:${slug}: ${message}`);
        }
      }
    }

    if (firstEmpty) {
      return {
        domain,
        status: 'resolved',
        board: firstEmpty,
        jobs: [],
        attempts,
        reason: 'board found but it has no open jobs',
        errors,
        domainMatch: false,
        matchedBy: 'slug-guess',
      };
    }

    return {
      domain,
      status: 'unresolved',
      jobs: [],
      attempts,
      reason: `no supported ATS board found for slug(s) ${candidateSlugs(domain).join(', ')}`,
      errors,
    };
  }
}

/** Formats a board as the canonical `provider:slug` string. */
export function boardKey(board: BoardTarget): string {
  return `${board.provider}:${board.companySlug}`;
}
