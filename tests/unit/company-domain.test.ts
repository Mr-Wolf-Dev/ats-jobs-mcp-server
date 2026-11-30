import { describe, expect, it } from 'vitest';
import {
  RESOLUTION_ORDER,
  candidateSlugs,
  normalizeCompanyDomain,
} from '../../src/domain/company-domain.js';

describe('normalizeCompanyDomain', () => {
  it('strips scheme, www, path, port and case', () => {
    expect(normalizeCompanyDomain('stripe.com')).toBe('stripe.com');
    expect(normalizeCompanyDomain('https://www.Stripe.com/jobs?x=1')).toBe('stripe.com');
    expect(normalizeCompanyDomain('  careers.bunq.com:443 ')).toBe('careers.bunq.com');
  });

  it('returns null for values that are not domains', () => {
    expect(normalizeCompanyDomain('')).toBeNull();
    expect(normalizeCompanyDomain('stripe')).toBeNull();
    expect(normalizeCompanyDomain('not a domain.com')).toBeNull();
    expect(normalizeCompanyDomain('http://')).toBeNull();
  });
});

describe('candidateSlugs', () => {
  it('uses the registrable label of the domain', () => {
    expect(candidateSlugs('stripe.com')).toEqual(['stripe']);
    expect(candidateSlugs('huggingface.co')).toEqual(['huggingface']);
    expect(candidateSlugs('careers.bunq.com')).toEqual(['bunq']);
  });

  it('handles two-level public suffixes', () => {
    expect(candidateSlugs('monzo.co.uk')).toEqual(['monzo']);
    expect(candidateSlugs('jobs.canva.com.au')).toEqual(['canva']);
  });

  it('adds a de-hyphenated variant', () => {
    expect(candidateSlugs('hugging-face.co')).toEqual(['hugging-face', 'huggingface']);
  });
});

describe('RESOLUTION_ORDER', () => {
  it('lists every supported ATS exactly once, SmartRecruiters last', () => {
    expect(RESOLUTION_ORDER).toEqual([
      'greenhouse',
      'lever',
      'ashby',
      'workable',
      'recruitee',
      'personio',
      'teamtailor',
      'smartrecruiters',
    ]);
  });
});
