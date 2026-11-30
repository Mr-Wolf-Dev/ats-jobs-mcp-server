import type { Server } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { filterAndDeduplicateJobs, summarizeHiringSignals } from '../domain/job-filter.js';
import { parseActorInput } from '../domain/job-schema.js';
import type { JobSource } from '../ports/job-source.js';
import type { BillingMeter } from '../shared/billing-meter.js';
import { createMcpHttpServer } from '../shared/mcp-http-server.js';
import { collectJobs, type AtsBillingEvent, type ExtractionSummary } from './apify-actor.js';
import { fetchAllBoards } from './ats-http-client.js';
import { AtsProviderSchema, WorkplaceTypeSchema, type NormalizedJob } from '../domain/job-schema.js';
import { parseSearchCriteria } from '../domain/job-index.js';
import { CompanySortSchema, parseCompanyCriteria } from '../domain/company-signals.js';
import {
  materializeIndexedJobs,
  searchHiringCompanies,
  searchJobIndex,
  type JobIndexReader,
} from './index-search.js';

export interface McpServerDependencies {
  source: JobSource;
  billing: BillingMeter<AtsBillingEvent>;
  /** Shared job index (search_jobs_index tool, domain lookups for companyDomains). */
  index?: JobIndexReader;
}

const MAX_INDEX_RESULTS = 25;

const MAX_MCP_DOMAINS = 25;

const companyDomainsParam = z
  .array(z.string().min(1))
  .max(MAX_MCP_DOMAINS)
  .optional()
  .describe(
    'Company websites to resolve to their public ATS board automatically (e.g. ["huggingface.co", "bunq.com"]). Each domain is matched to the first supported ATS (Greenhouse, Lever, Ashby, Workable, Recruitee, Personio, Teamtailor, SmartRecruiters) whose board slug equals the domain name.',
  );

const boardsParam = z
  .array(z.string().min(1))
  .optional()
  .describe(
    'Board identifiers ("provider:slug" or ATS URLs, e.g. ["greenhouse:stripe", "ashby:openai", "workable:huggingface", "teamtailor:oatly"]). Provide boards, companyDomains, or both.',
  );

async function gatherJobs(
  deps: McpServerDependencies,
  raw: Record<string, unknown>,
): Promise<{ jobs: NormalizedJob[]; summary: ExtractionSummary }> {
  const criteria = parseActorInput(raw);
  if (criteria.targets.length === 0 && criteria.domains.length === 0) {
    throw new Error('Provide at least one board or one valid company domain.');
  }
  const jobs: NormalizedJob[] = [];
  const summary = await collectJobs(criteria, { source: deps.source, ...(deps.index ? { index: deps.index } : {}) }, async (batch) => {
    jobs.push(...batch);
  });
  // Same ordering as the board-only path: newest first across all companies.
  jobs.sort((a, b) =>
    a.postedAt === b.postedAt
      ? a.jobId.localeCompare(b.jobId)
      : a.postedAt === null
        ? 1
        : b.postedAt === null
          ? -1
          : b.postedAt.localeCompare(a.postedAt),
  );
  return { jobs, summary };
}

function resolutionReport(summary: ExtractionSummary): Record<string, unknown> {
  return {
    failedBoards: summary.failedBoards,
    resolvedCompanies: summary.resolved,
    unresolvedCompanies: summary.unresolved,
    skippedCompanies: summary.skipped,
  };
}

export function createConfiguredMcpServer(deps: McpServerDependencies): McpServer {
  const server = new McpServer({
    name: 'ats-jobs-mcp-server',
    version: '0.1.0',
  });

  server.registerTool(
    'search_ats_jobs',
    {
      description:
        'Search and filter normalized jobs across Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Recruitee, Personio and Teamtailor boards, given board slugs or plain company domains.',
      inputSchema: {
        boards: boardsParam,
        companyDomains: companyDomainsParam,
        keywords: z
          .array(z.string())
          .optional()
          .describe('Keywords to match in title, department, or description'),
        locations: z.array(z.string()).optional().describe('Location substrings to match'),
        departments: z.array(z.string()).optional().describe('Department substrings to match'),
        remoteOnly: z.boolean().optional().describe('Only return remote-friendly jobs'),
        postedAfter: z.string().optional().describe('Minimum publication date (YYYY-MM-DD)'),
        includeDescription: z.boolean().optional().describe('Include plain-text job description'),
        maxItems: z.number().int().min(1).max(500).optional().describe('Maximum jobs to return'),
      },
    },
    async ({
      boards,
      companyDomains,
      keywords,
      locations,
      departments,
      remoteOnly,
      postedAfter,
      includeDescription,
      maxItems,
    }) => {
      const { jobs, summary } = await gatherJobs(deps, {
        boards: boards ?? [],
        companyDomains: companyDomains ?? [],
        keywords: keywords ?? [],
        locations: locations ?? [],
        departments: departments ?? [],
        remoteOnly: remoteOnly ?? false,
        postedAfter,
        includeDescription: includeDescription ?? false,
        maxItems: maxItems ?? 50,
      });
      await deps.billing.charge('mcp-query', 1);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { count: jobs.length, jobs, ...resolutionReport(summary) },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'get_company_jobs',
    {
      description: 'Fetch all active normalized jobs for a single company ATS board.',
      inputSchema: {
        board: z
          .string()
          .min(1)
          .describe(
            'Single board ("greenhouse:stripe", "lever:spotify", "workable:huggingface", "personio:1komma5grad", or ATS URL)',
          ),
        remoteOnly: z.boolean().optional().describe('Only return remote-friendly jobs'),
        includeDescription: z.boolean().optional().describe('Include plain-text job description'),
        maxItems: z.number().int().min(1).max(500).optional().describe('Maximum jobs to return'),
      },
    },
    async ({ board, remoteOnly, includeDescription, maxItems }) => {
      const criteria = parseActorInput({
        boards: [board],
        remoteOnly: remoteOnly ?? false,
        includeDescription: includeDescription ?? false,
        maxItems: maxItems ?? 50,
      });

      const { jobs: rawJobs, failedBoards } = await fetchAllBoards(deps.source, criteria.targets, {
        includeDescription: criteria.includeDescription,
        maxItems: criteria.maxItems,
      });

      const jobs = filterAndDeduplicateJobs(rawJobs, criteria);
      await deps.billing.charge('mcp-query', 1);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ board, count: jobs.length, jobs, failedBoards }, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    'detect_hiring_signals',
    {
      description:
        'Analyze B2B hiring intent across ATS boards or company domains (remote ratio, salary transparency, breakdown by company, department, and seniority).',
      inputSchema: {
        boards: boardsParam,
        companyDomains: companyDomainsParam,
        keywords: z
          .array(z.string())
          .optional()
          .describe('Optional role keywords (e.g. ["Head of Sales", "AI"])'),
        postedAfter: z
          .string()
          .optional()
          .describe('Only analyze jobs posted on or after YYYY-MM-DD'),
      },
    },
    async ({ boards, companyDomains, keywords, postedAfter }) => {
      const { jobs, summary } = await gatherJobs(deps, {
        boards: boards ?? [],
        companyDomains: companyDomains ?? [],
        keywords: keywords ?? [],
        postedAfter,
        includeDescription: false,
        maxItems: 500,
      });
      const signals = summarizeHiringSignals(jobs);
      await deps.billing.charge('mcp-query', 1);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                signals,
                sampleJobs: jobs.slice(0, 10),
                ...resolutionReport(summary),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'search_jobs_index',
    {
      description:
        'Search open jobs across ALL boards in the shared ATS index (thousands of companies on Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Recruitee, Personio, Teamtailor) without knowing any board slug. Refreshed on a schedule: each result carries indexUpdatedAt. Ranked by keyword relevance, then recency.',
      inputSchema: {
        keywords: z
          .array(z.string())
          .optional()
          .describe('Any keyword must appear in title, department or company name (e.g. ["rust", "platform engineer"])'),
        companies: z.array(z.string()).optional().describe('Company name or slug substrings'),
        locations: z
          .array(z.string())
          .optional()
          .describe('Location substrings, e.g. ["Berlin", "Germany", "Remote"]'),
        departments: z.array(z.string()).optional().describe('Department substrings'),
        providers: z.array(AtsProviderSchema).optional().describe('Restrict to these ATS'),
        workplaceTypes: z.array(WorkplaceTypeSchema).optional().describe('remote, hybrid, onsite, unknown'),
        remoteOnly: z.boolean().optional().describe('Only remote-friendly jobs'),
        postedWithinDays: z.number().int().min(1).max(365).optional().describe('Only jobs published in the last N days'),
        includeDescription: z
          .boolean()
          .optional()
          .describe('Fetch live descriptions for the returned jobs (slower; default false)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_INDEX_RESULTS)
          .optional()
          .describe(`Maximum jobs to return (1-${MAX_INDEX_RESULTS}, default 10)`),
      },
    },
    async ({ limit, includeDescription, ...filters }) => {
      const criteria = parseSearchCriteria({
        ...filters,
        includeDescription: includeDescription ?? false,
        maxItems: limit ?? 10,
      });
      const result = deps.index
        ? await searchJobIndex(deps.index, criteria, new Date())
        : null;
      if (!result || result.status !== 'ok') {
        throw new Error(
          result?.status === 'unavailable'
            ? (result.warning ?? 'The shared job index is unavailable right now.')
            : 'The shared job index has not been built yet: use search_ats_jobs with boards or companyDomains.',
        );
      }
      const { items } = await materializeIndexedJobs(result.jobs, {
        includeDescription: criteria.includeDescription,
        indexUpdatedAt: result.indexUpdatedAt ?? '',
        source: deps.source,
      });
      await deps.billing.charge('mcp-query', 1);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                count: items.length,
                matched: result.matched,
                jobs: items,
                index: {
                  version: result.indexVersion,
                  updatedAt: result.indexUpdatedAt,
                  ageHours: result.indexAgeHours,
                  stale: result.stale,
                  ...(result.warning ? { warning: result.warning } : {}),
                },
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerTool(
    'search_hiring_companies',
    {
      description:
        'List companies hiring now from the shared ATS index: one record per company board with open jobs, jobs by department and seniority, jobs first seen in the last 7/30 days, remote share, top locations and the careers page URL. Filter by role keywords, departments, locations, ATS, remote; sort by open jobs or recent openings.',
      inputSchema: {
        keywords: z
          .array(z.string())
          .optional()
          .describe('Only count jobs whose title, department or company name contains any keyword (e.g. ["account executive"])'),
        departments: z.array(z.string()).optional().describe('Only count jobs in these department substrings'),
        locations: z.array(z.string()).optional().describe('Only count jobs in these location substrings, e.g. ["Germany", "Remote"]'),
        providers: z.array(AtsProviderSchema).optional().describe('Restrict to these ATS'),
        remoteOnly: z.boolean().optional().describe('Only count remote-friendly jobs'),
        minOpenJobs: z.number().int().min(1).optional().describe('Minimum matching open jobs per company (default 1)'),
        sortBy: CompanySortSchema.optional().describe('openJobs (default) or recentOpenings (jobs first seen in the last 7, then 30 days)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_INDEX_RESULTS)
          .optional()
          .describe(`Maximum companies to return (1-${MAX_INDEX_RESULTS}, default 10)`),
      },
    },
    async ({ limit, ...filters }) => {
      const criteria = parseCompanyCriteria({ ...filters, maxItems: limit ?? 10 });
      const result = deps.index ? await searchHiringCompanies(deps.index, criteria, new Date()) : null;
      if (!result || result.status !== 'ok') {
        throw new Error(
          result?.status === 'unavailable'
            ? (result.warning ?? 'The shared job index is unavailable right now.')
            : 'The shared job index has not been built yet: use search_ats_jobs with boards or companyDomains.',
        );
      }
      await deps.billing.charge('mcp-query', 1);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                count: result.companies.length,
                matched: result.matched,
                companies: result.companies,
                index: {
                  version: result.indexVersion,
                  updatedAt: result.indexUpdatedAt,
                  ageHours: result.indexAgeHours,
                  stale: result.stale,
                  ...(result.warning ? { warning: result.warning } : {}),
                },
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  return server;
}

/**
 * Creates a stateless Streamable HTTP MCP server compatible with Apify Standby mode.
 */
export function createAtsMcpHttpServer(deps: McpServerDependencies): Server {
  return createMcpHttpServer({
    serviceName: 'ats-jobs-mcp-server',
    createServer: () => createConfiguredMcpServer(deps),
  });
}
