import { describe, expect, it } from 'vitest';
import {
  CDX_QUERIES,
  SlugIndexAccumulator,
  boardFromCrawledUrl,
  parseCdxLines,
} from '../../src/domain/slug-discovery.js';

describe('boardFromCrawledUrl', () => {
  it.each([
    ['https://boards.greenhouse.io/stripe/jobs/123', 'greenhouse', 'stripe'],
    ['https://job-boards.greenhouse.io/Anthropic?gh_src=x', 'greenhouse', 'Anthropic'],
    ['https://boards.greenhouse.io/embed/job_board?for=figma&b=x', 'greenhouse', 'figma'],
    ['https://jobs.lever.co/spotify/abc-123/apply', 'lever', 'spotify'],
    ['https://jobs.ashbyhq.com/openai/1234', 'ashby', 'openai'],
    ['https://apply.workable.com/huggingface/j/ABC123/', 'workable', 'huggingface'],
    ['https://bunq.recruitee.com/o/backend-engineer', 'recruitee', 'bunq'],
    ['https://1komma5grad.jobs.personio.de/job/123?language=de', 'personio', '1komma5grad'],
    ['https://ottonova.jobs.personio.com/', 'personio', 'ottonova'],
    ['https://oatly.teamtailor.com/jobs/1-x', 'teamtailor', 'oatly'],
    ['https://jobs.smartrecruiters.com/BoschGroup/7439-x', 'smartrecruiters', 'BoschGroup'],
    ['http://careers.smartrecruiters.com/Visa', 'smartrecruiters', 'Visa'],
  ])('extracts %s', (url, provider, slug) => {
    expect(boardFromCrawledUrl(url)).toEqual({ provider, companySlug: slug });
  });

  it.each([
    'https://jobs.lever.co/robots.txt',
    'https://boards.greenhouse.io/',
    'https://boards.greenhouse.io/embed/job_board',
    'https://jobs.ashbyhq.com/api/non-user-graphql',
    'https://apply.workable.com/j/ABC123',
    'https://apply.workable.com/api/v1/widget/accounts/x',
    'https://www.recruitee.com/pricing',
    'https://app.teamtailor.com/login',
    'https://company.na.teamtailor.com/jobs',
    'https://jobs.ashbyhq.com/Some%20Company/123',
    'https://jobs.smartrecruiters.com/sitemap.xml',
    'https://example.com/careers',
    'not a url',
  ])('rejects %s', (url) => {
    expect(boardFromCrawledUrl(url)).toBeNull();
  });
});

describe('parseCdxLines', () => {
  it('reads url fields from CDX NDJSON and skips blank or malformed lines', () => {
    const body = [
      '{"url": "https://jobs.lever.co/spotify/1", "status": "200"}',
      '',
      '<html>oops</html>',
      '{"status": "404"}',
      '{"url": "https://jobs.lever.co/acme", "status": "301"}',
    ].join('\n');
    expect(parseCdxLines(body)).toEqual([
      'https://jobs.lever.co/spotify/1',
      'https://jobs.lever.co/acme',
    ]);
  });
});

describe('CDX_QUERIES', () => {
  it('covers every supported provider', () => {
    const providers = new Set(CDX_QUERIES.map((q) => q.provider));
    expect([...providers].sort()).toEqual([
      'ashby',
      'greenhouse',
      'lever',
      'personio',
      'recruitee',
      'smartrecruiters',
      'teamtailor',
      'workable',
    ]);
  });
});

describe('SlugIndexAccumulator', () => {
  it('normalises, dedupes case-insensitively, counts hits and keeps first-seen casing', () => {
    const acc = new SlugIndexAccumulator();
    acc.addUrl('https://jobs.smartrecruiters.com/BoschGroup/1');
    acc.addUrl('https://jobs.smartrecruiters.com/boschgroup/2');
    acc.addUrl('https://boards.greenhouse.io/stripe/jobs/1');
    acc.addUrl('https://job-boards.greenhouse.io/STRIPE/jobs/2');
    acc.addUrl('https://Bunq.recruitee.com/o/x');
    acc.addUrl('https://jobs.lever.co/robots.txt');

    const index = acc.toIndex({
      createdAt: '2026-11-30T10:00:00.000Z',
      collections: ['CC-MAIN-2026-47'],
      failedPages: [],
    });

    expect(index.boards).toEqual([
      { provider: 'greenhouse', slug: 'stripe', hits: 2 },
      { provider: 'recruitee', slug: 'bunq', hits: 1 },
      { provider: 'smartrecruiters', slug: 'BoschGroup', hits: 2 },
    ]);
    expect(index.counts).toEqual({
      greenhouse: 1,
      lever: 0,
      ashby: 0,
      smartrecruiters: 1,
      workable: 0,
      recruitee: 1,
      personio: 0,
      teamtailor: 0,
    });
    expect(index.version).toBe('20261130T100000Z');
    expect(index.urlsSeen).toBe(6);
  });

  it('merges extra boards (owner seeds) with domain and company name', () => {
    const acc = new SlugIndexAccumulator();
    acc.addBoard({ provider: 'lever', companySlug: 'spotify' }, { domain: 'spotify.com' });
    const index = acc.toIndex({ createdAt: '2026-11-30T10:00:00.000Z', collections: [], failedPages: [] });
    expect(index.boards).toEqual([
      { provider: 'lever', slug: 'spotify', hits: 0, domain: 'spotify.com' },
    ]);
  });
});
