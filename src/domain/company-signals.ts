import { z } from 'zod';
import { countDepartments } from './hiring-history.js';
import type { IndexedJob } from './job-index.js';
import { AtsProviderSchema, type AtsProvider, type Seniority } from './job-schema.js';

/**
 * Companies mode: one record per board of the job index ("companies hiring now"), built from the
 * same compact job records as search mode. All counts are over the jobs that match the job-level
 * filters (keywords, departments, locations, remoteOnly); `totalOpenJobs` is the whole board.
 */

export const COMPANY_TOP_DEPARTMENTS = 25;
export const COMPANY_TOP_LOCATIONS = 5;
export const OTHER_DEPARTMENTS = '(other departments)';

export const CompanySortSchema = z.enum(['openJobs', 'recentOpenings']);
export type CompanySort = z.infer<typeof CompanySortSchema>;

export const CompanyCriteriaSchema = z.object({
  /** Any keyword must appear in a job's title, department or company name. */
  keywords: z.array(z.string().trim().min(1)).default([]),
  departments: z.array(z.string().trim().min(1)).default([]),
  /** Location substrings, as in search mode. */
  locations: z.array(z.string().trim().min(1)).default([]),
  providers: z.array(AtsProviderSchema).default([]),
  remoteOnly: z.boolean().default(false),
  /** Companies need at least this many matching open jobs. */
  minOpenJobs: z.number().int().min(1).max(100_000).default(1),
  sortBy: CompanySortSchema.default('openJobs'),
  maxItems: z.number().int().min(1).max(2000).default(100),
});
export type CompanyCriteria = z.infer<typeof CompanyCriteriaSchema>;

export function parseCompanyCriteria(raw: unknown): CompanyCriteria {
  return CompanyCriteriaSchema.parse(raw ?? {});
}

/** Public careers page of a board. */
export function careersUrl(provider: AtsProvider, slug: string): string {
  switch (provider) {
    case 'greenhouse':
      return `https://job-boards.greenhouse.io/${slug}`;
    case 'lever':
      return `https://jobs.lever.co/${slug}`;
    case 'ashby':
      return `https://jobs.ashbyhq.com/${slug}`;
    case 'smartrecruiters':
      return `https://jobs.smartrecruiters.com/${slug}`;
    case 'workable':
      return `https://apply.workable.com/${slug}/`;
    case 'recruitee':
      return `https://${slug}.recruitee.com/`;
    case 'personio':
      return `https://${slug}.jobs.personio.de/`;
    case 'teamtailor':
      return `https://${slug}.teamtailor.com/jobs`;
  }
}

export type SeniorityBand = 'entry' | 'mid' | 'senior' | 'leadership' | 'unknown';

/**
 * Folds the job's seniority (inferred from its title by the ATS parsers, see `inferSeniority`:
 * "Intern", "Junior", "Senior", "Staff", "Lead", "Head of", "Director"...) into five bands:
 * entry = intern + junior, mid, senior = senior + staff, leadership = lead + executive, unknown
 * (no level word in the title, the most common case).
 */
export function seniorityBand(seniority: Seniority): SeniorityBand {
  switch (seniority) {
    case 'intern':
    case 'junior':
      return 'entry';
    case 'mid':
      return 'mid';
    case 'senior':
    case 'staff':
      return 'senior';
    case 'lead':
    case 'executive':
      return 'leadership';
    case 'unknown':
      return 'unknown';
  }
}

export interface CompanyRecord {
  recordType: 'company';
  companyName: string;
  provider: AtsProvider;
  companySlug: string;
  /** `provider:slug`, usable as-is in `boards`. */
  board: string;
  careersUrl: string;
  /** Company's own domain, when the index learned it. */
  companyDomain?: string;
  /** Open jobs matching the filters (all open jobs without filters). */
  openJobs: number;
  /** All open jobs of the board in the index. */
  totalOpenJobs: number;
  jobsByDepartment: Record<string, number>;
  jobsBySeniority: Record<SeniorityBand, number>;
  /** Matching jobs whose id the index first saw in the last 7 / 30 days; null before history exists. */
  jobsFirstSeenLast7Days: number | null;
  jobsFirstSeenLast30Days: number | null;
  remoteJobs: number;
  /** remoteJobs / openJobs, two decimals. */
  remoteShare: number;
  topLocations: Array<{ location: string; jobs: number }>;
  /** When the board was last fetched (ISO time). */
  indexUpdatedAt: string;
}

const DAY_MS = 86_400_000;

/** Aggregates the jobs of one board, in O(departments + locations) memory. */
export class CompanyAccumulator {
  private companyName: string;
  private total = 0;
  private matching = 0;
  private remote = 0;
  private withHistory = 0;
  private firstSeen: string[] = [];
  private latestFetch: string | null = null;
  private readonly departments: Array<{ department: string | null }> = [];
  private readonly locations = new Map<string, number>();
  private readonly seniority: Record<SeniorityBand, number> = { entry: 0, mid: 0, senior: 0, leadership: 0, unknown: 0 };

  constructor(
    readonly provider: AtsProvider,
    readonly slug: string,
  ) {
    this.companyName = slug;
  }

  /** Adds one job of the board; `matches` = it passes the job-level filters. */
  add(job: IndexedJob, matches: boolean): void {
    this.total += 1;
    if (this.total === 1) this.companyName = job.companyName;
    if (job.fetchedAt && (this.latestFetch === null || job.fetchedAt > this.latestFetch)) {
      this.latestFetch = job.fetchedAt;
    }
    if (!matches) return;
    this.matching += 1;
    if (job.isRemote) this.remote += 1;
    this.departments.push({ department: job.department });
    this.seniority[seniorityBand(job.seniority)] += 1;
    const location = job.location.trim();
    if (location && location !== 'Unspecified') {
      this.locations.set(location, (this.locations.get(location) ?? 0) + 1);
    }
    if (job.firstSeenAt) {
      this.withHistory += 1;
      this.firstSeen.push(job.firstSeenAt);
    }
  }

  get openJobs(): number {
    return this.matching;
  }

  toRecord(meta: { now: Date; indexCreatedAt: string; companyDomain?: string }): CompanyRecord {
    const { departments, otherDepartmentJobs } = countDepartments(this.departments, COMPANY_TOP_DEPARTMENTS);
    const since = (days: number) => new Date(meta.now.getTime() - days * DAY_MS).toISOString();
    const recent = (days: number) =>
      this.withHistory === 0 ? null : this.firstSeen.filter((at) => at >= since(days)).length;
    const topLocations = [...this.locations]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, COMPANY_TOP_LOCATIONS)
      .map(([location, jobs]) => ({ location, jobs }));
    return {
      recordType: 'company',
      companyName: this.companyName,
      provider: this.provider,
      companySlug: this.slug,
      board: `${this.provider}:${this.slug}`,
      careersUrl: careersUrl(this.provider, this.slug),
      ...(meta.companyDomain ? { companyDomain: meta.companyDomain } : {}),
      openJobs: this.matching,
      totalOpenJobs: this.total,
      jobsByDepartment: otherDepartmentJobs > 0 ? { ...departments, [OTHER_DEPARTMENTS]: otherDepartmentJobs } : departments,
      jobsBySeniority: { ...this.seniority },
      jobsFirstSeenLast7Days: recent(7),
      jobsFirstSeenLast30Days: recent(30),
      remoteJobs: this.remote,
      remoteShare: this.matching > 0 ? Math.round((this.remote / this.matching) * 100) / 100 : 0,
      topLocations,
      indexUpdatedAt: this.latestFetch ?? meta.indexCreatedAt,
    };
  }
}

type Ranked = Pick<CompanyRecord, 'board' | 'openJobs' | 'jobsFirstSeenLast7Days' | 'jobsFirstSeenLast30Days'>;

/** Best first. `openJobs`: most matching jobs; `recentOpenings`: most jobs first seen in 7, then 30 days. */
export function compareCompanies(sortBy: CompanySort): (a: Ranked, b: Ranked) => number {
  const recent7 = (r: Ranked) => r.jobsFirstSeenLast7Days ?? -1;
  const recent30 = (r: Ranked) => r.jobsFirstSeenLast30Days ?? -1;
  return (a, b) => {
    const keys =
      sortBy === 'openJobs'
        ? [b.openJobs - a.openJobs, recent7(b) - recent7(a), recent30(b) - recent30(a)]
        : [recent7(b) - recent7(a), recent30(b) - recent30(a), b.openJobs - a.openJobs];
    return keys.find((d) => d !== 0) ?? a.board.localeCompare(b.board);
  };
}
