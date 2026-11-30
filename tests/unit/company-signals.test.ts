import { describe, expect, it } from 'vitest';
import {
  CompanyAccumulator,
  careersUrl,
  compareCompanies,
  parseCompanyCriteria,
  seniorityBand,
  type CompanyRecord,
} from '../../src/domain/company-signals.js';
import type { IndexedJob } from '../../src/domain/job-index.js';

const NOW = new Date('2026-12-10T06:00:00Z');

function job(overrides: Partial<IndexedJob> = {}): IndexedJob {
  return {
    jobId: 'greenhouse:acme:1',
    provider: 'greenhouse',
    companySlug: 'acme',
    companyName: 'Acme',
    title: 'Engineer',
    department: 'Engineering',
    location: 'Berlin, Germany',
    workplaceType: 'onsite',
    isRemote: false,
    employmentType: null,
    seniority: 'unknown',
    salaryMin: null,
    salaryMax: null,
    salaryCurrency: null,
    postedAt: null,
    jobUrl: 'https://acme.com/jobs/1',
    applyUrl: null,
    fetchedAt: '2026-12-09T06:00:00.000Z',
    firstSeenAt: '2026-11-01T06:00:00.000Z',
    ...overrides,
  };
}

describe('careersUrl', () => {
  it('builds the public board URL of every supported ATS', () => {
    expect(careersUrl('greenhouse', 'stripe')).toBe('https://job-boards.greenhouse.io/stripe');
    expect(careersUrl('lever', 'spotify')).toBe('https://jobs.lever.co/spotify');
    expect(careersUrl('ashby', 'openai')).toBe('https://jobs.ashbyhq.com/openai');
    expect(careersUrl('smartrecruiters', 'BoschGroup')).toBe('https://jobs.smartrecruiters.com/BoschGroup');
    expect(careersUrl('workable', 'huggingface')).toBe('https://apply.workable.com/huggingface/');
    expect(careersUrl('recruitee', 'bunq')).toBe('https://bunq.recruitee.com/');
    expect(careersUrl('personio', '1komma5grad')).toBe('https://1komma5grad.jobs.personio.de/');
    expect(careersUrl('teamtailor', 'oatly')).toBe('https://oatly.teamtailor.com/jobs');
  });
});

describe('seniorityBand', () => {
  it('folds the title-inferred seniority into five bands', () => {
    expect(seniorityBand('intern')).toBe('entry');
    expect(seniorityBand('junior')).toBe('entry');
    expect(seniorityBand('mid')).toBe('mid');
    expect(seniorityBand('senior')).toBe('senior');
    expect(seniorityBand('staff')).toBe('senior');
    expect(seniorityBand('lead')).toBe('leadership');
    expect(seniorityBand('executive')).toBe('leadership');
    expect(seniorityBand('unknown')).toBe('unknown');
  });
});

describe('parseCompanyCriteria', () => {
  it('defaults to companies with at least one open job, sorted by open jobs, 100 records', () => {
    expect(parseCompanyCriteria({})).toMatchObject({ minOpenJobs: 1, sortBy: 'openJobs', maxItems: 100, remoteOnly: false });
    expect(() => parseCompanyCriteria({ sortBy: 'velocity' })).toThrow();
    expect(() => parseCompanyCriteria({ minOpenJobs: 0 })).toThrow();
  });
});

describe('CompanyAccumulator', () => {
  it('summarizes the matching jobs of one board into a company record', () => {
    const acc = new CompanyAccumulator('greenhouse', 'acme');
    const jobs = [
      job({ jobId: 'a1', title: 'Senior Engineer', seniority: 'senior', firstSeenAt: '2026-12-08T06:00:00.000Z' }),
      job({ jobId: 'a2', title: 'Intern', seniority: 'intern', isRemote: true, location: 'Remote', firstSeenAt: '2026-11-20T06:00:00.000Z' }),
      job({ jobId: 'a3', title: 'Head of Sales', seniority: 'executive', department: 'Sales' }),
      job({ jobId: 'a4', title: 'Engineer', department: null, location: 'Berlin, Germany', fetchedAt: '2026-12-09T07:00:00.000Z' }),
    ];
    for (const j of jobs) acc.add(j, j.jobId !== 'a3');
    const record = acc.toRecord({ now: NOW, indexCreatedAt: '2026-12-09T06:00:00.000Z', companyDomain: 'acme.com' });
    expect(record).toEqual({
      recordType: 'company',
      companyName: 'Acme',
      provider: 'greenhouse',
      companySlug: 'acme',
      board: 'greenhouse:acme',
      careersUrl: 'https://job-boards.greenhouse.io/acme',
      companyDomain: 'acme.com',
      openJobs: 3,
      totalOpenJobs: 4,
      jobsByDepartment: { Engineering: 2, Unspecified: 1 },
      jobsBySeniority: { entry: 1, mid: 0, senior: 1, leadership: 0, unknown: 1 },
      jobsFirstSeenLast7Days: 1,
      jobsFirstSeenLast30Days: 2,
      remoteJobs: 1,
      remoteShare: 0.33,
      topLocations: [
        { location: 'Berlin, Germany', jobs: 2 },
        { location: 'Remote', jobs: 1 },
      ],
      indexUpdatedAt: '2026-12-09T07:00:00.000Z',
    });
  });

  it('reports first-seen counts as null when the board has no history yet, and omits an unknown domain', () => {
    const acc = new CompanyAccumulator('lever', 'acme');
    const { firstSeenAt, ...legacy } = job();
    void firstSeenAt;
    acc.add(legacy, true);
    const record = acc.toRecord({ now: NOW, indexCreatedAt: '2026-12-09T06:00:00.000Z' });
    expect(record.jobsFirstSeenLast7Days).toBeNull();
    expect(record.jobsFirstSeenLast30Days).toBeNull();
    expect(record).not.toHaveProperty('companyDomain');
  });

  it('caps departments at 25 (rest summed) and locations at 5, ignoring Unspecified locations', () => {
    const acc = new CompanyAccumulator('greenhouse', 'big');
    for (let i = 0; i < 40; i += 1) {
      acc.add(job({ jobId: `d${i}`, department: `Dept ${String(i).padStart(2, '0')}`, location: i < 10 ? `City ${i % 7}` : 'Unspecified' }), true);
    }
    const record = acc.toRecord({ now: NOW, indexCreatedAt: 'x' });
    expect(Object.keys(record.jobsByDepartment)).toHaveLength(26);
    expect(record.jobsByDepartment['(other departments)']).toBe(15);
    expect(record.topLocations).toHaveLength(5);
    expect(record.topLocations.some((l) => l.location === 'Unspecified')).toBe(false);
  });
});

describe('compareCompanies', () => {
  const rec = (board: string, openJobs: number, last7: number | null, last30: number | null): CompanyRecord =>
    ({ board, openJobs, jobsFirstSeenLast7Days: last7, jobsFirstSeenLast30Days: last30 }) as CompanyRecord;

  it('sorts by open jobs (ties: recent openings, then board) or by recent openings', () => {
    const records = [rec('b', 10, 1, 2), rec('a', 10, 3, 3), rec('c', 50, 0, 0), rec('d', 5, null, null), rec('e', 5, 9, 9)];
    expect([...records].sort(compareCompanies('openJobs')).map((r) => r.board)).toEqual(['c', 'a', 'b', 'e', 'd']);
    expect([...records].sort(compareCompanies('recentOpenings')).map((r) => r.board)).toEqual(['e', 'a', 'b', 'c', 'd']);
  });
});
