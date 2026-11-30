import type { AtsProvider } from './job-schema.js';

/**
 * Fixed probing order for `companyDomains`: the most common tech-startup ATS first,
 * SmartRecruiters last because unknown companies answer 200 with an empty list there.
 */
export const RESOLUTION_ORDER: readonly AtsProvider[] = [
  'greenhouse',
  'lever',
  'ashby',
  'workable',
  'recruitee',
  'personio',
  'teamtailor',
  'smartrecruiters',
];

/** Second-level labels that form a public suffix together with the ccTLD (`co.uk`, `com.au`, ...). */
const SECOND_LEVEL_SUFFIX_LABELS = new Set([
  'co',
  'com',
  'net',
  'org',
  'ac',
  'gov',
  'edu',
  'ltd',
  'plc',
]);

const HOSTNAME_REGEX = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Normalizes user input such as `https://www.Stripe.com/jobs` to a bare hostname (`stripe.com`).
 * Returns null when the value is not a plausible domain.
 */
export function normalizeCompanyDomain(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (value.length === 0 || /\s/.test(value)) {
    return null;
  }

  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  value = value.split(/[/?#]/, 1)[0] ?? '';
  value = value
    .replace(/^[^@]*@/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
  value = value.replace(/^www\d*\./, '');

  return HOSTNAME_REGEX.test(value) ? value : null;
}

/**
 * Returns the candidate ATS slugs for a domain: the registrable label
 * (`careers.bunq.com` -> `bunq`, `monzo.co.uk` -> `monzo`) plus a de-hyphenated variant.
 */
export function candidateSlugs(domain: string): string[] {
  const labels = domain.split('.').filter(Boolean);
  if (labels.length < 2) {
    return [];
  }

  const tld = labels[labels.length - 1] ?? '';
  const second = labels[labels.length - 2] ?? '';
  const hasTwoLevelSuffix =
    labels.length >= 3 && tld.length === 2 && SECOND_LEVEL_SUFFIX_LABELS.has(second);
  const label = labels[labels.length - (hasTwoLevelSuffix ? 3 : 2)] ?? '';

  const variants = [label, label.replace(/-/g, '')].filter((v) => v.length > 0);
  return [...new Set(variants)];
}

/**
 * Reduces a hostname to its registrable domain (`careers.bunq.com` -> `bunq.com`,
 * `jobs.monzo.co.uk` -> `monzo.co.uk`) with the same small public-suffix heuristic as
 * candidateSlugs. Returns null for hosts that are not plausible public domains.
 */
export function registrableDomain(host: string): string | null {
  const normalized = normalizeCompanyDomain(host);
  if (normalized === null) {
    return null;
  }
  const labels = normalized.split('.');
  const tld = labels[labels.length - 1] ?? '';
  const second = labels[labels.length - 2] ?? '';
  const hasTwoLevelSuffix =
    labels.length >= 3 && tld.length === 2 && SECOND_LEVEL_SUFFIX_LABELS.has(second);
  return labels.slice(-(hasTwoLevelSuffix ? 3 : 2)).join('.');
}
