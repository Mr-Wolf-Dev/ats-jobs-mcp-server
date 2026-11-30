import type { AtsProvider } from './job-schema.js';

/**
 * History of the job index (schema 1.1+): a first-seen time per job id, carried from one
 * generation to the next, and an append-only daily rollup with one row per board.
 *
 * First seen is the refresh that first found the job id, never the ATS date: Greenhouse
 * falls back to `updated_at`, which moves on every edit and would inflate "new" counts.
 * History starts with the first refresh of a build that writes it.
 */

/** Departments kept per rollup row; the remaining jobs are summed in `otherDepartmentJobs`. */
export const ROLLUP_TOP_DEPARTMENTS = 10;

export const UNSPECIFIED_DEPARTMENT = 'Unspecified';

export interface DepartmentCounts {
  /** Department -> open jobs, largest first, at most `topN` entries. */
  departments: Record<string, number>;
  /** Jobs in departments beyond the top N. */
  otherDepartmentJobs: number;
}

/** Counts jobs per department (null = Unspecified), largest first, keeping the top N. */
export function countDepartments(
  jobs: ReadonlyArray<{ department: string | null }>,
  topN: number,
): DepartmentCounts {
  const counts = new Map<string, number>();
  for (const job of jobs) {
    const name = job.department?.trim() || UNSPECIFIED_DEPARTMENT;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  // Stable: equal counts keep first-seen order.
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  const kept = sorted.slice(0, topN);
  const other = sorted.slice(topN).reduce((sum, [, n]) => sum + n, 0);
  return { departments: Object.fromEntries(kept), otherDepartmentJobs: other };
}

/**
 * First-seen time of a job found in the previous generation. Records written before schema 1.1
 * have no `firstSeenAt`: the time their board was fetched (or the generation time) is the
 * earliest moment the index can vouch for.
 */
export function previousFirstSeen(
  record: { firstSeenAt?: string; fetchedAt?: string },
  generationCreatedAt: string,
): string {
  return record.firstSeenAt ?? record.fetchedAt ?? generationCreatedAt;
}

/** What the previous generation knew about one board. */
export interface PreviousBoard {
  jobIds: ReadonlySet<string> | ReadonlyMap<string, unknown>;
  /** Open jobs the previous generation stored for this board (0 when absent). */
  boardJobs: number;
}

/** One line of `rollup.YYYYMMDD` (gzip NDJSON). */
export interface RollupRow {
  provider: AtsProvider;
  slug: string;
  companyName: string;
  /** Company's own domain when known (learned from job URLs or the board directory). */
  domain?: string;
  openJobs: number;
  departments: Record<string, number>;
  otherDepartmentJobs?: number;
  /** Job ids not present in the previous generation; null without a previous generation. */
  newJobs: number | null;
  previousOpenJobs: number | null;
  fetchedAt: string;
}

export function buildRollupRow(input: {
  provider: AtsProvider;
  slug: string;
  companyName: string;
  domain: string | null;
  jobs: ReadonlyArray<{ jobId: string; department: string | null }>;
  previous: PreviousBoard | null;
  fetchedAt: string;
}): RollupRow {
  const { departments, otherDepartmentJobs } = countDepartments(input.jobs, ROLLUP_TOP_DEPARTMENTS);
  const previous = input.previous;
  return {
    provider: input.provider,
    slug: input.slug,
    companyName: input.companyName,
    ...(input.domain ? { domain: input.domain } : {}),
    openJobs: input.jobs.length,
    departments,
    ...(otherDepartmentJobs > 0 ? { otherDepartmentJobs } : {}),
    newJobs: previous ? input.jobs.filter((job) => !previous.jobIds.has(job.jobId)).length : null,
    previousOpenJobs: previous ? previous.boardJobs : null,
    fetchedAt: input.fetchedAt,
  };
}
