import { load, type CheerioAPI } from 'cheerio';
import {
  extractSalaryFromText,
  formatCompanySlug,
  inferSeniority,
  inferWorkplaceType,
  stripHtml,
  toIsoDate,
} from './ats-parsers.js';
import type { NormalizedJob, SalaryPeriod } from './job-schema.js';

function clean(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const n = typeof value === 'number' ? value : Number(String(value).replaceAll(',', ''));
  return Number.isFinite(n) ? n : null;
}

function joinDistinct(parts: Array<string | null | undefined>, sep = ', '): string {
  const seen: string[] = [];
  for (const part of parts) {
    const value = part?.trim();
    if (value && !seen.some((s) => s.toLowerCase() === value.toLowerCase())) {
      seen.push(value);
    }
  }
  return seen.join(sep);
}

/** Joins parts, skipping any part already contained in the text built so far. */
function appendIfMissing(parts: Array<string | null | undefined>, sep = ', '): string {
  let out = '';
  for (const part of parts) {
    const value = part?.trim();
    if (value && !out.toLowerCase().includes(value.toLowerCase())) {
      out = out ? `${out}${sep}${value}` : value;
    }
  }
  return out;
}

function toSalaryPeriod(raw: unknown): SalaryPeriod | null {
  const value = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (/year|annual/.test(value)) return 'yearly';
  if (/month/.test(value)) return 'monthly';
  if (/week/.test(value)) return 'weekly';
  if (/day|daily/.test(value)) return 'daily';
  if (/hour/.test(value)) return 'hourly';
  return null;
}

function isHttpUrl(value: string | null): value is string {
  return value !== null && /^https?:\/\//i.test(value);
}

/** Structured salary when present, otherwise the free-text fallback (period unknown). */
function resolveSalary(
  min: number | null,
  max: number | null,
  currency: string | null,
  period: SalaryPeriod | null,
  text: string,
): Pick<NormalizedJob, 'salaryMin' | 'salaryMax' | 'salaryCurrency' | 'salaryPeriod'> {
  if (min !== null || max !== null) {
    return { salaryMin: min, salaryMax: max, salaryCurrency: currency, salaryPeriod: period };
  }
  const fromText = extractSalaryFromText(text);
  return { ...fromText, salaryPeriod: null };
}

// ---------------------------------------------------------------- Workable

interface WorkableJobRaw {
  title?: string;
  shortcode?: string;
  employment_type?: string;
  telecommuting?: boolean;
  department?: string;
  url?: string;
  shortlink?: string;
  application_url?: string;
  published_on?: string;
  created_at?: string;
  country?: string;
  city?: string;
  state?: string;
  experience?: string;
  description?: string;
  requirements?: string;
  benefits?: string;
}

/**
 * Parses the public Workable widget API (`apply.workable.com/api/v1/widget/accounts/<slug>`).
 * Descriptions are only present when the board was fetched with `?details=true`.
 */
export function parseWorkableResponse(
  payload: unknown,
  companySlug: string,
  includeDescription: boolean,
): NormalizedJob[] {
  const board = payload as { name?: string; jobs?: WorkableJobRaw[] } | null;
  if (!board || !Array.isArray(board.jobs)) {
    return [];
  }

  const companyName = clean(board.name) ?? formatCompanySlug(companySlug);
  const results: NormalizedJob[] = [];

  for (const job of board.jobs) {
    const title = clean(job.title);
    const jobUrl = clean(job.url) ?? clean(job.shortlink);
    if (!job.shortcode || !title || !isHttpUrl(jobUrl)) {
      continue;
    }

    const location = joinDistinct([job.city, job.state, job.country]) || 'Unspecified';
    const workplace = inferWorkplaceType(null, job.telecommuting === true ? true : null, location);
    const plain = [job.description, job.requirements, job.benefits]
      .map((part) => (part ? stripHtml(part) : ''))
      .filter(Boolean)
      .join(' ');
    const applyUrl = clean(job.application_url);

    results.push({
      jobId: `workable:${companySlug}:${job.shortcode}`,
      provider: 'workable',
      companySlug,
      companyName,
      title,
      department: clean(job.department),
      location,
      workplaceType: workplace.workplaceType,
      isRemote: workplace.isRemote,
      employmentType: clean(job.employment_type),
      seniority: inferSeniority(title, job.experience),
      ...resolveSalary(null, null, null, null, plain),
      postedAt: toIsoDate(job.published_on ?? job.created_at),
      jobUrl,
      applyUrl: isHttpUrl(applyUrl) ? applyUrl : jobUrl,
      description: includeDescription && plain.length > 0 ? plain : null,
    });
  }

  return results;
}

// ---------------------------------------------------------------- Recruitee

interface RecruiteeOfferRaw {
  id?: number | string;
  title?: string;
  company_name?: string;
  department?: string;
  location?: string;
  city?: string;
  country?: string;
  remote?: boolean;
  hybrid?: boolean;
  on_site?: boolean;
  employment_type_code?: string;
  experience_code?: string;
  salary?: {
    min?: unknown;
    max?: unknown;
    period?: string | null;
    currency?: string | null;
  } | null;
  published_at?: string;
  created_at?: string;
  careers_url?: string;
  careers_apply_url?: string;
  description?: string;
  requirements?: string;
}

const RECRUITEE_EMPLOYMENT_BASE: Record<string, string> = {
  fulltime: 'Full-time',
  parttime: 'Part-time',
  freelance: 'Freelance',
  internship: 'Internship',
  temporary: 'Temporary',
  traineeship: 'Traineeship',
  volunteer: 'Volunteer',
};

function formatRecruiteeEmploymentType(code: string | undefined): string | null {
  if (!code) {
    return null;
  }
  const [base = '', ...rest] = code.split('_');
  const label = RECRUITEE_EMPLOYMENT_BASE[base] ?? base.charAt(0).toUpperCase() + base.slice(1);
  const qualifier = rest.join(' ');
  if (qualifier === 'fixed term') {
    return `${label} (fixed term)`;
  }
  return label || null;
}

/** Recruitee dates look like `2026-11-24 10:10:44 UTC`. */
function recruiteeDate(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  return toIsoDate(value.replace(' UTC', 'Z').replace(' ', 'T'));
}

/**
 * Parses the Recruitee careers site API (`<slug>.recruitee.com/api/offers/`).
 */
export function parseRecruiteeResponse(
  payload: unknown,
  companySlug: string,
  includeDescription: boolean,
): NormalizedJob[] {
  const offers = (payload as { offers?: RecruiteeOfferRaw[] } | null)?.offers;
  if (!Array.isArray(offers)) {
    return [];
  }

  const results: NormalizedJob[] = [];

  for (const offer of offers) {
    const title = clean(offer.title);
    const jobUrl = clean(offer.careers_url);
    if (offer.id === undefined || !title || !isHttpUrl(jobUrl)) {
      continue;
    }

    const location =
      clean(offer.location) ?? (joinDistinct([offer.city, offer.country]) || 'Unspecified');
    const rawType = offer.remote
      ? 'remote'
      : offer.hybrid
        ? 'hybrid'
        : offer.on_site
          ? 'onsite'
          : null;
    const workplace = inferWorkplaceType(rawType, offer.remote === true ? true : null, location);
    const plain = [offer.description, offer.requirements]
      .map((part) => (part ? stripHtml(part) : ''))
      .filter(Boolean)
      .join(' ');
    const applyUrl = clean(offer.careers_apply_url);
    const experience = offer.experience_code?.replaceAll('_', '-');

    results.push({
      jobId: `recruitee:${companySlug}:${offer.id}`,
      provider: 'recruitee',
      companySlug,
      companyName: clean(offer.company_name) ?? formatCompanySlug(companySlug),
      title,
      department: clean(offer.department),
      location,
      workplaceType: workplace.workplaceType,
      isRemote: workplace.isRemote,
      employmentType: formatRecruiteeEmploymentType(offer.employment_type_code),
      seniority: inferSeniority(title, experience),
      ...resolveSalary(
        toNumber(offer.salary?.min),
        toNumber(offer.salary?.max),
        clean(offer.salary?.currency ?? undefined),
        toSalaryPeriod(offer.salary?.period),
        plain,
      ),
      postedAt: recruiteeDate(offer.published_at ?? offer.created_at),
      jobUrl,
      applyUrl: isHttpUrl(applyUrl) ? applyUrl : jobUrl,
      description: includeDescription && plain.length > 0 ? plain : null,
    });
  }

  return results;
}

// ---------------------------------------------------------------- XML helpers

function loadXml(xml: string): CheerioAPI | null {
  if (typeof xml !== 'string' || !/^\s*(?:<\?xml[^>]*>\s*)?<(?:workzag-jobs|rss)\b/i.test(xml)) {
    return null;
  }
  return load(xml, { xml: true });
}

// ---------------------------------------------------------------- Personio

/**
 * Parses the Personio career page XML feed (`<slug>.jobs.personio.de/xml`).
 * Personio has no URL field: the public job page is `https://<slug>.jobs.personio.de/job/<id>`.
 */
export function parsePersonioXml(
  xml: string,
  companySlug: string,
  includeDescription: boolean,
): NormalizedJob[] {
  const $ = loadXml(xml);
  if (!$) {
    return [];
  }

  const results: NormalizedJob[] = [];

  $('position').each((_, el) => {
    const pos = $(el);
    const id = clean(pos.children('id').text());
    const title = clean(pos.children('name').text());
    if (!id || !title) {
      return;
    }

    const offices = [
      pos.children('office').text(),
      ...pos
        .children('additionalOffices')
        .children('office')
        .map((__, o) => $(o).text())
        .get(),
    ];
    const location = joinDistinct(offices, '; ') || 'Unspecified';
    const workplace = inferWorkplaceType(null, null, location);

    const sections = pos
      .find('jobDescriptions > jobDescription')
      .map((__, d) => {
        const name = clean($(d).children('name').text());
        const text = stripHtml($(d).children('value').text());
        return text ? (name ? `${name}: ${text}` : text) : '';
      })
      .get()
      .filter(Boolean);
    const plain = sections.join(' ');

    const salary = pos.children('salaryInformation');
    const employmentType = joinDistinct([
      pos.children('employmentType').text(),
      pos.children('schedule').text(),
    ]);
    const jobUrl = `https://${companySlug}.jobs.personio.de/job/${encodeURIComponent(id)}`;

    results.push({
      jobId: `personio:${companySlug}:${id}`,
      provider: 'personio',
      companySlug,
      companyName: clean(pos.children('subcompany').text()) ?? formatCompanySlug(companySlug),
      title,
      department: clean(pos.children('department').text()),
      location,
      workplaceType: workplace.workplaceType,
      isRemote: workplace.isRemote,
      employmentType: employmentType || null,
      seniority: inferSeniority(title, pos.children('seniority').text()),
      ...resolveSalary(
        toNumber(salary.children('min').text()),
        toNumber(salary.children('max').text()),
        clean(salary.children('currencyCode').text()),
        toSalaryPeriod(salary.children('type').text()),
        plain,
      ),
      postedAt: toIsoDate(clean(pos.children('createdAt').text())),
      jobUrl,
      applyUrl: `${jobUrl}#apply`,
      description: includeDescription && plain.length > 0 ? plain : null,
    });
  });

  return results;
}

// ---------------------------------------------------------------- Teamtailor

const TEAMTAILOR_REMOTE_STATUS: Record<string, string> = {
  fully: 'remote',
  hybrid: 'hybrid',
  onsite: 'onsite',
  temporary: 'remote',
};

/**
 * Parses a Teamtailor career site RSS feed (`<slug>.teamtailor.com/jobs.rss`).
 */
export function parseTeamtailorRss(
  xml: string,
  companySlug: string,
  includeDescription: boolean,
): NormalizedJob[] {
  const $ = loadXml(xml);
  if (!$) {
    return [];
  }

  const companyName =
    clean($('channel').first().children('title').text()) ?? formatCompanySlug(companySlug);
  const results: NormalizedJob[] = [];

  $('item').each((_, el) => {
    const item = $(el);
    const title = clean(item.children('title').text());
    const link = clean(item.children('link').text());
    const guid = clean(item.children('guid').text()) ?? link;
    if (!title || !guid || !isHttpUrl(link)) {
      return;
    }

    const loc = item.find('tt\\:location').first();
    const location =
      appendIfMissing([
        loc.children('tt\\:name').text(),
        loc.children('tt\\:city').text(),
        loc.children('tt\\:country').text(),
      ]) || 'Unspecified';
    const status = item.children('remoteStatus').text().trim().toLowerCase();
    const rawType = TEAMTAILOR_REMOTE_STATUS[status] ?? null;
    const workplace = inferWorkplaceType(rawType, null, location);
    const plain = stripHtml(item.children('description').text());

    results.push({
      jobId: `teamtailor:${companySlug}:${guid}`,
      provider: 'teamtailor',
      companySlug,
      companyName,
      title,
      department: clean(item.children('tt\\:department').text()),
      location,
      workplaceType: workplace.workplaceType,
      isRemote: workplace.isRemote,
      employmentType: null,
      seniority: inferSeniority(title),
      ...resolveSalary(null, null, null, null, plain),
      postedAt: toIsoDate(clean(item.children('pubDate').text())),
      jobUrl: link,
      applyUrl: link,
      description: includeDescription && plain.length > 0 ? plain : null,
    });
  });

  return results;
}
