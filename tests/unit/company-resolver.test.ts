import { describe, expect, it } from 'vitest';
import { CompanyBoardResolver } from '../../src/adapters/company-resolver.js';
import type { BoardTarget, NormalizedJob } from '../../src/domain/job-schema.js';
import { RobotsDisallowedError, type JobSource } from '../../src/ports/job-source.js';
import { HttpStatusError } from '../../src/shared/http-client.js';

function job(target: BoardTarget, id: string): NormalizedJob {
  return {
    jobId: `${target.provider}:${target.companySlug}:${id}`,
    provider: target.provider,
    companySlug: target.companySlug,
    companyName: target.companySlug,
    title: 'Engineer',
    department: null,
    location: 'Remote',
    workplaceType: 'remote',
    isRemote: true,
    employmentType: null,
    seniority: 'unknown',
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    postedAt: '2026-11-20',
    jobUrl: 'https://example.com/j/1',
    applyUrl: null,
    description: null,
  };
}

/** Fake source: `boards` maps "provider:slug" to a job count; anything else is a 404. */
function fakeSource(boards: Record<string, number | Error>): JobSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async fetchBoardJobs(target) {
      const key = `${target.provider}:${target.companySlug}`;
      calls.push(key);
      const entry = boards[key];
      if (entry instanceof Error) {
        throw entry;
      }
      if (entry === undefined) {
        throw new HttpStatusError(404, `https://ats.example/${key}`);
      }
      return Array.from({ length: entry }, (_, i) => job(target, String(i + 1)));
    },
  };
}

const OPTS = { includeDescription: false, maxItems: 100 };

describe('CompanyBoardResolver', () => {
  it('probes providers in fixed order and stops at the first board with open jobs', async () => {
    const source = fakeSource({ 'workable:huggingface': 3, 'teamtailor:huggingface': 5 });
    const resolver = new CompanyBoardResolver(source);

    const result = await resolver.resolve('huggingface.co', OPTS);

    expect(result.status).toBe('resolved');
    expect(result.board).toEqual({ provider: 'workable', companySlug: 'huggingface' });
    expect(result.jobs).toHaveLength(3);
    expect(source.calls).toEqual([
      'greenhouse:huggingface',
      'lever:huggingface',
      'ashby:huggingface',
      'workable:huggingface',
    ]);
  });

  it('caches the resolution per domain within a run', async () => {
    const source = fakeSource({ 'greenhouse:stripe': 2 });
    const resolver = new CompanyBoardResolver(source);

    await resolver.resolve('stripe.com', OPTS);
    await resolver.resolve('https://www.stripe.com/jobs', OPTS);

    expect(source.calls).toEqual(['greenhouse:stripe']);
  });

  it('reports unresolved companies with the reason and every attempt', async () => {
    const source = fakeSource({});
    const resolver = new CompanyBoardResolver(source);

    const result = await resolver.resolve('nobody-here.io', OPTS);

    expect(result.status).toBe('unresolved');
    expect(result.board).toBeUndefined();
    expect(result.jobs).toEqual([]);
    // 8 providers x 2 slug variants
    expect(result.attempts).toBe(16);
    expect(result.reason).toMatch(/no supported ATS board/i);
  });

  it('ignores empty SmartRecruiters boards (unknown companies return 200 with no content)', async () => {
    const source = fakeSource({ 'smartrecruiters:acme': 0 });
    const resolver = new CompanyBoardResolver(source);

    const result = await resolver.resolve('acme.com', OPTS);

    expect(result.status).toBe('unresolved');
  });

  it('falls back to the first existing but empty board when no board has open jobs', async () => {
    const source = fakeSource({ 'recruitee:tellent': 0, 'teamtailor:tellent': 0 });
    const resolver = new CompanyBoardResolver(source);

    const result = await resolver.resolve('tellent.com', OPTS);

    expect(result.status).toBe('resolved');
    expect(result.board).toEqual({ provider: 'recruitee', companySlug: 'tellent' });
    expect(result.jobs).toEqual([]);
    expect(result.reason).toMatch(/no open jobs/i);
  });

  it('keeps probing past robots refusals and transient errors, and reports them', async () => {
    const source = fakeSource({
      'greenhouse:polestar': new Error('Timeout awaiting request'),
      'teamtailor:polestar': new RobotsDisallowedError('https://polestar.teamtailor.com/jobs.rss'),
    });
    const resolver = new CompanyBoardResolver(source);

    const result = await resolver.resolve('polestar.com', OPTS);

    expect(result.status).toBe('unresolved');
    expect(result.errors).toEqual([
      'greenhouse:polestar: Timeout awaiting request',
      'teamtailor:polestar: blocked by robots.txt (https://polestar.teamtailor.com/jobs.rss)',
    ]);
  });

  it('returns unresolved for invalid domains without any request', async () => {
    const source = fakeSource({});
    const resolver = new CompanyBoardResolver(source);

    const result = await resolver.resolve('not a domain', OPTS);

    expect(result.status).toBe('unresolved');
    expect(result.reason).toMatch(/invalid domain/i);
    expect(source.calls).toEqual([]);
  });
});

describe('CompanyBoardResolver domainMatch', () => {
  it('flags resolutions whose job URLs live on the company domain', async () => {
    const source: JobSource = {
      async fetchBoardJobs(target) {
        if (target.provider === 'recruitee' && target.companySlug === 'bunq') {
          return [{ ...job(target, '1'), jobUrl: 'https://careers.bunq.com/o/role' }];
        }
        if (target.provider === 'ashby' && target.companySlug === 'lunar') {
          return [{ ...job(target, '1'), jobUrl: 'https://jobs.ashbyhq.com/lunar/1' }];
        }
        throw new HttpStatusError(404, 'https://ats.example');
      },
    };
    const resolver = new CompanyBoardResolver(source);

    const bunq = await resolver.resolve('bunq.com', OPTS);
    const lunar = await resolver.resolve('lunar.app', OPTS);

    expect(bunq.domainMatch).toBe(true);
    expect(lunar.domainMatch).toBe(false);
  });

  it('uses the index domain lookup first (no namesake probing) and falls back on 404', async () => {
    const source = fakeSource({ 'teamtailor:lunarbank': 4, 'ashby:lunar': 15 });
    const lookups: string[] = [];
    const resolver = new CompanyBoardResolver(source, undefined, async (domain) => {
      lookups.push(domain);
      if (domain === 'lunar.app') return { provider: 'teamtailor', companySlug: 'lunarbank' };
      if (domain === 'gone.io') return { provider: 'lever', companySlug: 'gone' };
      return null;
    });

    const lunar = await resolver.resolve('lunar.app', OPTS);
    expect(lunar).toMatchObject({
      status: 'resolved',
      board: { provider: 'teamtailor', companySlug: 'lunarbank' },
      domainMatch: true,
      matchedBy: 'index',
      attempts: 1,
    });
    expect(lunar.jobs).toHaveLength(4);

    const gone = await resolver.resolve('gone.io', OPTS);
    expect(gone.status).toBe('unresolved');
    expect(source.calls.slice(0, 2)).toEqual(['teamtailor:lunarbank', 'lever:gone']);
    expect(source.calls).toContain('greenhouse:gone');
    expect(lookups).toEqual(['lunar.app', 'gone.io']);
  });

  it('looks a career subdomain up by its registrable domain (the domain map key)', async () => {
    const source = fakeSource({ 'recruitee:bunq': 3 });
    const lookups: string[] = [];
    const resolver = new CompanyBoardResolver(source, undefined, async (domain) => {
      lookups.push(domain);
      return domain === 'bunq.com' ? { provider: 'recruitee', companySlug: 'bunq' } : null;
    });
    const result = await resolver.resolve('https://careers.bunq.com/jobs', OPTS);
    expect(result).toMatchObject({
      domain: 'careers.bunq.com',
      status: 'resolved',
      matchedBy: 'index',
      board: { provider: 'recruitee', companySlug: 'bunq' },
      attempts: 1,
    });
    expect(lookups).toEqual(['careers.bunq.com', 'bunq.com']);

    // A domain that already is registrable is looked up once.
    lookups.length = 0;
    await resolver.resolve('monzo.co.uk', OPTS);
    expect(lookups).toEqual(['monzo.co.uk']);
  });

  it('keeps guessing when the lookup itself fails', async () => {
    const source = fakeSource({ 'ashby:acme': 1 });
    const resolver = new CompanyBoardResolver(source, undefined, async () => {
      throw new Error('kv down');
    });
    const result = await resolver.resolve('acme.com', OPTS);
    expect(result).toMatchObject({ status: 'resolved', matchedBy: 'slug-guess' });
  });
});
