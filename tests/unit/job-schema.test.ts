import { describe, expect, it } from 'vitest';
import { parseActorInput, parseBoardTarget } from '../../src/domain/job-schema.js';

describe('parseBoardTarget', () => {
  it('parses provider:slug format for all 4 ATS providers', () => {
    expect(parseBoardTarget('greenhouse:stripe')).toEqual({
      provider: 'greenhouse',
      companySlug: 'stripe',
    });
    expect(parseBoardTarget('LEVER:spotify')).toEqual({
      provider: 'lever',
      companySlug: 'spotify',
    });
    expect(parseBoardTarget('ashby:openai')).toEqual({
      provider: 'ashby',
      companySlug: 'openai',
    });
    expect(parseBoardTarget('smartrecruiters:BoschGroup')).toEqual({
      provider: 'smartrecruiters',
      companySlug: 'BoschGroup',
    });
  });

  it('parses full ATS board URLs', () => {
    expect(parseBoardTarget('https://boards.greenhouse.io/stripe')).toEqual({
      provider: 'greenhouse',
      companySlug: 'stripe',
    });
    expect(parseBoardTarget('https://job-boards.greenhouse.io/figma/jobs/123')).toEqual({
      provider: 'greenhouse',
      companySlug: 'figma',
    });
    expect(parseBoardTarget('https://jobs.lever.co/spotify')).toEqual({
      provider: 'lever',
      companySlug: 'spotify',
    });
    expect(parseBoardTarget('https://jobs.ashbyhq.com/openai/abc')).toEqual({
      provider: 'ashby',
      companySlug: 'openai',
    });
    expect(parseBoardTarget('https://jobs.smartrecruiters.com/BoschGroup')).toEqual({
      provider: 'smartrecruiters',
      companySlug: 'BoschGroup',
    });
  });

  it('throws on unsupported or empty board targets', () => {
    expect(() => parseBoardTarget('')).toThrow();
    expect(() => parseBoardTarget('workday:acme')).toThrow();
    expect(() => parseBoardTarget('https://example.com/jobs')).toThrow();
  });
});

describe('parseActorInput', () => {
  it('applies defaults and deduplicates board targets', () => {
    const parsed = parseActorInput({
      boards: [
        'greenhouse:stripe',
        'https://boards.greenhouse.io/Stripe',
        'ashby:openai',
      ],
    });

    expect(parsed.targets).toEqual([
      { provider: 'greenhouse', companySlug: 'stripe' },
      { provider: 'ashby', companySlug: 'openai' },
    ]);
    expect(parsed.remoteOnly).toBe(false);
    expect(parsed.includeDescription).toBe(false);
    expect(parsed.maxItems).toBe(100);
  });

  it('validates postedAfter format and maxItems range', () => {
    expect(() => parseActorInput({ postedAfter: '2026/11/01' })).toThrow();
    expect(() => parseActorInput({ maxItems: 0 })).toThrow();
    expect(() => parseActorInput({ maxItems: 2001 })).toThrow();
  });
});

describe('parseBoardTarget (Workable, Recruitee, Personio, Teamtailor)', () => {
  it('parses provider:slug for the new providers', () => {
    expect(parseBoardTarget('workable:huggingface')).toEqual({
      provider: 'workable',
      companySlug: 'huggingface',
    });
    expect(parseBoardTarget('recruitee:bunq')).toEqual({ provider: 'recruitee', companySlug: 'bunq' });
    expect(parseBoardTarget('personio:1komma5grad')).toEqual({
      provider: 'personio',
      companySlug: '1komma5grad',
    });
    expect(parseBoardTarget('teamtailor:oatly')).toEqual({ provider: 'teamtailor', companySlug: 'oatly' });
  });

  it('parses public board URLs of the new providers', () => {
    expect(parseBoardTarget('https://apply.workable.com/huggingface/')).toEqual({
      provider: 'workable',
      companySlug: 'huggingface',
    });
    expect(parseBoardTarget('https://bunq.recruitee.com/o/some-job')).toEqual({
      provider: 'recruitee',
      companySlug: 'bunq',
    });
    expect(parseBoardTarget('https://1komma5grad.jobs.personio.de/job/2712319')).toEqual({
      provider: 'personio',
      companySlug: '1komma5grad',
    });
    expect(parseBoardTarget('https://personio.jobs.personio.com/')).toEqual({
      provider: 'personio',
      companySlug: 'personio',
    });
    expect(parseBoardTarget('https://oatly.teamtailor.com/jobs')).toEqual({
      provider: 'teamtailor',
      companySlug: 'oatly',
    });
  });

  it('rejects Workable non-board paths and hostname-unsafe subdomain slugs', () => {
    expect(() => parseBoardTarget('https://apply.workable.com/j/81B46579FE')).toThrow();
    expect(() => parseBoardTarget('recruitee:bad_slug.com')).toThrow();
    expect(() => parseBoardTarget('teamtailor:a.b')).toThrow();
  });
});

describe('parseActorInput companyDomains', () => {
  it('normalizes and deduplicates domains and keeps invalid ones aside', () => {
    const parsed = parseActorInput({
      companyDomains: ['stripe.com', 'https://www.stripe.com/jobs', 'Bunq.com', 'not a domain'],
    });

    expect(parsed.domains).toEqual(['stripe.com', 'bunq.com']);
    expect(parsed.invalidDomains).toEqual(['not a domain']);
    expect(parsed.targets).toEqual([]);
  });

  it('defaults to no domains', () => {
    const parsed = parseActorInput({ boards: ['greenhouse:stripe'] });
    expect(parsed.domains).toEqual([]);
    expect(parsed.invalidDomains).toEqual([]);
  });
});
