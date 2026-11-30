import { z } from 'zod';
import { normalizeCompanyDomain } from './company-domain.js';

export const AtsProviderSchema = z.enum([
  'greenhouse',
  'lever',
  'ashby',
  'smartrecruiters',
  'workable',
  'recruitee',
  'personio',
  'teamtailor',
]);
export type AtsProvider = z.infer<typeof AtsProviderSchema>;

export interface BoardTarget {
  provider: AtsProvider;
  companySlug: string;
}

const PROVIDER_URL_PATTERNS: Array<{ provider: AtsProvider; regex: RegExp }> = [
  {
    provider: 'greenhouse',
    regex: /^https?:\/\/(?:boards|job-boards)\.greenhouse\.io\/([a-zA-Z0-9._-]+)/i,
  },
  {
    provider: 'lever',
    regex: /^https?:\/\/jobs\.lever\.co\/([a-zA-Z0-9._-]+)/i,
  },
  {
    provider: 'ashby',
    regex: /^https?:\/\/jobs\.ashbyhq\.com\/([a-zA-Z0-9._-]+)/i,
  },
  {
    provider: 'smartrecruiters',
    regex: /^https?:\/\/jobs\.smartrecruiters\.com\/([a-zA-Z0-9._-]+)/i,
  },
  {
    provider: 'workable',
    regex: /^https?:\/\/apply\.workable\.com\/(?!(?:j|api)(?:[/?#]|$))([a-zA-Z0-9_-]+)/i,
  },
  {
    provider: 'recruitee',
    regex: /^https?:\/\/([a-zA-Z0-9-]+)\.recruitee\.com(?:[/?#]|$)/i,
  },
  {
    provider: 'personio',
    regex: /^https?:\/\/([a-zA-Z0-9-]+)\.jobs\.personio\.(?:de|com)(?:[/?#]|$)/i,
  },
  {
    provider: 'teamtailor',
    regex: /^https?:\/\/([a-zA-Z0-9-]+)\.teamtailor\.com(?:[/?#]|$)/i,
  },
];

/** Providers whose board slug is a hostname label (`<slug>.recruitee.com`, ...). */
export const SUBDOMAIN_PROVIDERS: ReadonlySet<AtsProvider> = new Set<AtsProvider>([
  'recruitee',
  'personio',
  'teamtailor',
]);

const HOST_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Validates a slug for its provider: subdomain providers need a valid DNS label.
 */
export function isValidSlug(provider: AtsProvider, slug: string): boolean {
  if (SUBDOMAIN_PROVIDERS.has(provider)) {
    return HOST_LABEL_REGEX.test(slug);
  }
  return /^[a-zA-Z0-9._-]+$/.test(slug);
}

/**
 * Parses a board identifier in `provider:slug` format or a public ATS board URL.
 */
export function parseBoardTarget(raw: string): BoardTarget {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error('Board target cannot be empty.');
  }

  for (const { provider, regex } of PROVIDER_URL_PATTERNS) {
    const match = trimmed.match(regex);
    const slug = match?.[1];
    if (slug) {
      return { provider, companySlug: slug };
    }
  }

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const rawProvider = trimmed.slice(0, colonIdx).toLowerCase();
    const companySlug = trimmed.slice(colonIdx + 1).trim();
    const parsedProvider = AtsProviderSchema.safeParse(rawProvider);
    if (parsedProvider.success && isValidSlug(parsedProvider.data, companySlug)) {
      return {
        provider: parsedProvider.data,
        companySlug,
      };
    }
  }

  throw new Error(
    `Invalid board target "${raw}". Expected "provider:slug" (${AtsProviderSchema.options.join('|')}) or a supported ATS board URL.`,
  );
}

export const RunModeSchema = z.enum(['boards', 'search', 'companies', 'refresh-index']);
export type RunMode = z.infer<typeof RunModeSchema>;

/** Reads `mode` from raw input; absent means the v0 behaviour (`boards`). */
export function parseRunMode(raw: unknown): RunMode {
  const value = (raw as { mode?: unknown } | null | undefined)?.mode;
  return RunModeSchema.parse(value ?? 'boards');
}

export const ActorInputSchema = z.object({
  boards: z.array(z.string().trim().min(1)).default([]),
  companyDomains: z.array(z.string().trim().min(1)).max(1000).default([]),
  keywords: z.array(z.string().trim().min(1)).default([]),
  locations: z.array(z.string().trim().min(1)).default([]),
  departments: z.array(z.string().trim().min(1)).default([]),
  remoteOnly: z.boolean().default(false),
  postedAfter: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'postedAfter must be YYYY-MM-DD')
    .optional(),
  includeDescription: z.boolean().default(false),
  maxItems: z.number().int().min(1).max(2000).default(100),
});

export type ActorInput = z.infer<typeof ActorInputSchema>;

export interface ParsedActorInput extends ActorInput {
  targets: BoardTarget[];
  /** Normalized, deduplicated company domains to resolve to an ATS board. */
  domains: string[];
  /** Raw `companyDomains` entries that are not valid domains (reported, never fetched). */
  invalidDomains: string[];
}

/**
 * Validates raw Actor/MCP input and parses deduplicated ATS board targets.
 */
export function parseActorInput(raw: unknown): ParsedActorInput {
  const parsed = ActorInputSchema.parse(raw ?? {});
  const seen = new Set<string>();
  const targets: BoardTarget[] = [];

  for (const rawBoard of parsed.boards) {
    const target = parseBoardTarget(rawBoard);
    const dedupeKey = `${target.provider}:${target.companySlug.toLowerCase()}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      targets.push(target);
    }
  }

  const domains: string[] = [];
  const invalidDomains: string[] = [];
  for (const rawDomain of parsed.companyDomains) {
    const domain = normalizeCompanyDomain(rawDomain);
    if (domain === null) {
      invalidDomains.push(rawDomain);
    } else if (!domains.includes(domain)) {
      domains.push(domain);
    }
  }

  return {
    ...parsed,
    targets,
    domains,
    invalidDomains,
  };
}

export const WorkplaceTypeSchema = z.enum(['remote', 'hybrid', 'onsite', 'unknown']);
export type WorkplaceType = z.infer<typeof WorkplaceTypeSchema>;

export const SenioritySchema = z.enum([
  'intern',
  'junior',
  'mid',
  'senior',
  'staff',
  'lead',
  'executive',
  'unknown',
]);
export type Seniority = z.infer<typeof SenioritySchema>;

export const SalaryPeriodSchema = z.enum(['yearly', 'monthly', 'weekly', 'daily', 'hourly']);
export type SalaryPeriod = z.infer<typeof SalaryPeriodSchema>;

export const NormalizedJobSchema = z.object({
  jobId: z.string().min(1),
  provider: AtsProviderSchema,
  companySlug: z.string().min(1),
  companyName: z.string().min(1),
  title: z.string().min(1),
  department: z.string().nullable(),
  location: z.string(),
  workplaceType: WorkplaceTypeSchema,
  isRemote: z.boolean(),
  employmentType: z.string().nullable(),
  seniority: SenioritySchema,
  salaryMin: z.number().nullable(),
  salaryMax: z.number().nullable(),
  salaryCurrency: z.string().nullable(),
  /** Pay period of salaryMin/salaryMax when the ATS states it (Recruitee, Personio). */
  salaryPeriod: SalaryPeriodSchema.nullable().optional(),
  postedAt: z.string().nullable(),
  jobUrl: z.string().url(),
  applyUrl: z.string().url().nullable(),
  description: z.string().nullable(),
  /** Company domain from `companyDomains` that resolved to this board. */
  companyDomain: z.string().optional(),
  /** Board (`provider:slug`) that a `companyDomains` entry resolved to. */
  resolvedBoard: z.string().optional(),
  /** Search mode only: when the shared index this job came from was refreshed (ISO time). */
  indexUpdatedAt: z.string().optional(),
});

export type NormalizedJob = z.infer<typeof NormalizedJobSchema>;
