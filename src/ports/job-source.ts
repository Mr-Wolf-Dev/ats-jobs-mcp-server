import type { BoardTarget, NormalizedJob } from '../domain/job-schema.js';

export interface FetchBoardOptions {
  includeDescription: boolean;
  maxItems: number;
}

export interface JobSource {
  fetchBoardJobs(target: BoardTarget, options: FetchBoardOptions): Promise<NormalizedJob[]>;
}

/**
 * Thrown by a JobSource when the board host's robots.txt does not allow fetching the feed.
 */
export class RobotsDisallowedError extends Error {
  constructor(readonly url: string) {
    super(`blocked by robots.txt (${url})`);
    this.name = 'RobotsDisallowedError';
  }
}
