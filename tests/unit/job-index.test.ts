import { describe, expect, it } from 'vitest';
import { registrableDomain } from '../../src/domain/company-domain.js';
import {
  INDEX_STALE_AFTER_HOURS,
  TopK,
  compareRanked,
  describeFilters,
  indexAgeHours,
  learnBoardDomain,
  matchesSearch,
  parseSearchCriteria,
  relevanceScore,
  sampleBoards,
  shardOf,
  toIndexedJob,
  versionStamp,
  type IndexedJob,
} from '../../src/domain/job-index.js';
import type { NormalizedJob } from '../../src/domain/job-schema.js';

function job(overrides: Partial<NormalizedJob> = {}): NormalizedJob {
  return {
    jobId: 'greenhouse:acme:1',
    provider: 'greenhouse',
    companySlug: 'acme',
    companyName: 'Acme',
    title: 'Backend Engineer',
    department: 'Engineering',
    location: 'Berlin, Germany',
    workplaceType: 'hybrid',
    isRemote: false,
    employmentType: null,
    seniority: 'mid',
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    postedAt: '2026-11-25',
    jobUrl: 'https://acme.com/jobs/1',
    applyUrl: null,
    description: 'Long description',
    ...overrides,
  };
}

describe('toIndexedJob', () => {
  it('drops description and resolution fields', () => {
    const indexed = toIndexedJob(job({ companyDomain: 'acme.com', resolvedBoard: 'greenhouse:acme' }));
    expect(indexed).not.toHaveProperty('description');
    expect(indexed).not.toHaveProperty('companyDomain');
    expect(indexed).not.toHaveProperty('resolvedBoard');
    expect(indexed.title).toBe('Backend Engineer');
  });
});

describe('shardOf', () => {
  it('is deterministic, case-insensitive and within range', () => {
    expect(shardOf('greenhouse:stripe', 64)).toBe(shardOf('greenhouse:Stripe', 64));
    for (const key of ['a', 'lever:x', 'ashby:openai', 'teamtailor:oatly']) {
      const shard = shardOf(key, 64);
      expect(shard).toBeGreaterThanOrEqual(0);
      expect(shard).toBeLessThan(64);
    }
  });

  it('spreads keys across shards', () => {
    const used = new Set<number>();
    for (let i = 0; i < 2000; i += 1) {
      used.add(shardOf(`greenhouse:company-${i}`, 64));
    }
    expect(used.size).toBe(64);
  });
});

describe('versionStamp', () => {
  it('formats a KV-safe UTC stamp', () => {
    expect(versionStamp(new Date('2026-11-30T09:05:07.123Z'))).toBe('20261130T090507Z');
  });
});

describe('registrableDomain / learnBoardDomain', () => {
  it('reduces hosts to the registrable domain', () => {
    expect(registrableDomain('careers.bunq.com')).toBe('bunq.com');
    expect(registrableDomain('jobs.monzo.co.uk')).toBe('monzo.co.uk');
    expect(registrableDomain('localhost')).toBeNull();
  });

  it('learns the company domain from job URLs that are not on an ATS host', () => {
    const jobs = [
      job({ jobUrl: 'https://stripe.com/jobs/search?gh_jid=1' }),
      job({ jobUrl: 'https://stripe.com/jobs/search?gh_jid=2' }),
      job({ jobUrl: 'https://boards.greenhouse.io/stripe/jobs/3' }),
    ];
    expect(learnBoardDomain(jobs)).toBe('stripe.com');
    expect(learnBoardDomain([job({ jobUrl: 'https://jobs.ashbyhq.com/acme/1' })])).toBeNull();
    expect(
      learnBoardDomain([job({ jobUrl: 'https://careers.bunq.com/o/x', applyUrl: null })]),
    ).toBe('bunq.com');
  });
});

describe('parseSearchCriteria', () => {
  it('applies defaults and validates providers', () => {
    const criteria = parseSearchCriteria({ keywords: ['rust'] });
    expect(criteria).toMatchObject({
      keywords: ['rust'],
      providers: [],
      workplaceTypes: [],
      remoteOnly: false,
      maxItems: 100,
    });
    expect(() => parseSearchCriteria({ providers: ['workday'] })).toThrow();
  });
});

describe('matchesSearch / relevanceScore', () => {
  const today = new Date('2026-11-30T12:00:00Z');
  const base = toIndexedJob(job());

  it('matches keywords on title, department and company name', () => {
    expect(matchesSearch(base, parseSearchCriteria({ keywords: ['backend'] }), today)).toBe(true);
    expect(matchesSearch(base, parseSearchCriteria({ keywords: ['ACME'] }), today)).toBe(true);
    expect(matchesSearch(base, parseSearchCriteria({ keywords: ['designer'] }), today)).toBe(false);
  });

  it('filters by company, location, department, provider, workplace type and remote', () => {
    const c = (raw: Record<string, unknown>) => parseSearchCriteria(raw);
    expect(matchesSearch(base, c({ companies: ['acm'] }), today)).toBe(true);
    expect(matchesSearch(base, c({ companies: ['globex'] }), today)).toBe(false);
    expect(matchesSearch(base, c({ locations: ['germany'] }), today)).toBe(true);
    expect(matchesSearch(base, c({ locations: ['france'] }), today)).toBe(false);
    expect(matchesSearch(base, c({ departments: ['eng'] }), today)).toBe(true);
    expect(matchesSearch(base, c({ providers: ['lever'] }), today)).toBe(false);
    expect(matchesSearch(base, c({ workplaceTypes: ['hybrid', 'remote'] }), today)).toBe(true);
    expect(matchesSearch(base, c({ workplaceTypes: ['onsite'] }), today)).toBe(false);
    expect(matchesSearch(base, c({ remoteOnly: true }), today)).toBe(false);
  });

  it('filters by postedWithinDays and postedAfter, excluding undated jobs', () => {
    const c = (raw: Record<string, unknown>) => parseSearchCriteria(raw);
    expect(matchesSearch(base, c({ postedWithinDays: 7 }), today)).toBe(true);
    expect(matchesSearch(base, c({ postedWithinDays: 3 }), today)).toBe(false);
    expect(matchesSearch(base, c({ postedAfter: '2026-11-26' }), today)).toBe(false);
    expect(
      matchesSearch(toIndexedJob(job({ postedAt: null })), c({ postedWithinDays: 30 }), today),
    ).toBe(false);
  });

  it('scores title hits above company and department hits', () => {
    const criteria = parseSearchCriteria({ keywords: ['engineer'] });
    const titleHit = relevanceScore(base, criteria);
    const deptHit = relevanceScore(
      toIndexedJob(job({ title: 'Recruiter', department: 'Engineering' })),
      criteria,
    );
    expect(titleHit).toBeGreaterThan(deptHit);
    expect(relevanceScore(base, parseSearchCriteria({}))).toBe(0);
  });
});

describe('TopK / compareRanked', () => {
  it('keeps the best k by score, then recency, then jobId', () => {
    const top = new TopK<{ score: number; job: IndexedJob }>(2, compareRanked);
    const mk = (id: string, score: number, postedAt: string | null) => ({
      score,
      job: toIndexedJob(job({ jobId: id, postedAt })),
    });
    top.push(mk('a', 0, '2026-11-01'));
    top.push(mk('b', 1, '2026-10-01'));
    top.push(mk('c', 0, '2026-11-20'));
    top.push(mk('d', 0, null));
    for (let i = 0; i < 50; i += 1) {
      top.push(mk(`z${i}`, 0, '2026-01-01'));
    }
    expect(top.values().map((r) => r.job.jobId)).toEqual(['b', 'c']);
    expect(top.size).toBeLessThanOrEqual(4);
  });
});

describe('indexAgeHours', () => {
  it('computes age and the stale threshold is 72 h', () => {
    expect(indexAgeHours('2026-11-30T00:00:00.000Z', new Date('2026-11-30T06:00:00Z'))).toBe(6);
    expect(INDEX_STALE_AFTER_HOURS).toBe(72);
  });
});

describe('sampleBoards', () => {
  it('returns a deterministic pseudo-random sample of the requested size', () => {
    const boards = Array.from({ length: 100 }, (_, i) => ({
      provider: 'greenhouse' as const,
      slug: `c${i}`,
    }));
    const a = sampleBoards(boards, 10);
    expect(a).toHaveLength(10);
    expect(sampleBoards(boards, 10)).toEqual(a);
    expect(a.map((b) => b.slug)).not.toEqual(boards.slice(0, 10).map((b) => b.slug));
    expect(sampleBoards(boards, 500)).toHaveLength(100);
  });
});

describe('describeFilters', () => {
  it('keeps only the filters a run actually used, without any user identifier', () => {
    expect(describeFilters({ keywords: ['rust'], locations: [], remoteOnly: false, maxItems: 10, token: 'x' })).toEqual({
      keywords: ['rust'],
      maxItems: 10,
    });
    expect(describeFilters({ remoteOnly: true, providers: ['lever'], postedWithinDays: 7 })).toEqual({
      remoteOnly: true,
      providers: ['lever'],
      postedWithinDays: 7,
    });
  });

  it('caps list length and string size so a pasted list cannot bloat the SUMMARY', () => {
    const filters = describeFilters({
      keywords: Array.from({ length: 50 }, (_, i) => `kw${i}`),
      companies: ['x'.repeat(500)],
    });
    expect(filters.keywords).toHaveLength(20);
    expect(filters.keywordsTotal).toBe(50);
    expect((filters.companies as string[])[0]).toHaveLength(80);
  });
});
