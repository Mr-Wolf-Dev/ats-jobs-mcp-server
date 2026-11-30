import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ROLLUP_TOP_DEPARTMENTS,
  buildRollupRow,
  countDepartments,
  previousFirstSeen,
} from '../../src/domain/hiring-history.js';

describe('countDepartments', () => {
  it('counts jobs per department, null as Unspecified, keeping the top N and summing the rest', () => {
    const jobs = [
      { department: 'Engineering' },
      { department: 'Engineering' },
      { department: 'Sales' },
      { department: null },
      { department: 'Legal' },
    ];
    expect(countDepartments(jobs, 2)).toEqual({
      departments: { Engineering: 2, Sales: 1 },
      otherDepartmentJobs: 2,
    });
    expect(countDepartments(jobs, 10)).toEqual({
      departments: { Engineering: 2, Sales: 1, Unspecified: 1, Legal: 1 },
      otherDepartmentJobs: 0,
    });
  });
});

describe('previousFirstSeen', () => {
  it('prefers the stored firstSeenAt, then the fetch time, then the generation time', () => {
    expect(previousFirstSeen({ firstSeenAt: 'a', fetchedAt: 'b' }, 'c')).toBe('a');
    expect(previousFirstSeen({ fetchedAt: 'b' }, 'c')).toBe('b');
    expect(previousFirstSeen({}, 'c')).toBe('c');
  });
});

describe('buildRollupRow', () => {
  const jobs = [
    { jobId: 'greenhouse:acme:1', department: 'Engineering' },
    { jobId: 'greenhouse:acme:2', department: 'Engineering' },
    { jobId: 'greenhouse:acme:3', department: 'Sales' },
  ];

  it('counts new job ids against the previous generation of the board', () => {
    const row = buildRollupRow({
      provider: 'greenhouse',
      slug: 'acme',
      companyName: 'Acme',
      domain: 'acme.com',
      jobs,
      previous: { jobIds: new Set(['greenhouse:acme:1']), boardJobs: 4 },
      fetchedAt: '2026-12-01T06:00:00.000Z',
    });
    expect(row).toEqual({
      provider: 'greenhouse',
      slug: 'acme',
      companyName: 'Acme',
      domain: 'acme.com',
      openJobs: 3,
      departments: { Engineering: 2, Sales: 1 },
      newJobs: 2,
      previousOpenJobs: 4,
      fetchedAt: '2026-12-01T06:00:00.000Z',
    });
  });

  it('reports null (unknown), not 0, when there is no previous generation; omits an unknown domain', () => {
    const row = buildRollupRow({
      provider: 'lever',
      slug: 'acme',
      companyName: 'Acme',
      domain: null,
      jobs,
      previous: null,
      fetchedAt: 't',
    });
    expect(row.newJobs).toBeNull();
    expect(row.previousOpenJobs).toBeNull();
    expect(row).not.toHaveProperty('domain');
    expect(row).not.toHaveProperty('otherDepartmentJobs');
  });

  it('keeps a full day (16k boards, big boards with many departments) under 1 MB gzipped', () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const lines: string[] = [];
    for (let b = 0; b < 16_000; b += 1) {
      // ~40% empty boards, most small, a few with 2,000 jobs over 60 departments.
      const size = b % 10 < 4 ? 0 : b % 100 === 0 ? 2000 : 1 + rand(60);
      const boardJobs = Array.from({ length: size }, (_, i) => ({
        jobId: `greenhouse:company-${b}:${i}`,
        department: `Department ${rand(size > 1000 ? 60 : 6)} ${['Engineering', 'Sales', 'Operations'][rand(3)]}`,
      }));
      const row = buildRollupRow({
        provider: 'greenhouse',
        slug: `company-${b}-${rand(1_000_000)}`,
        companyName: `Company ${b} ${rand(1_000_000)}`,
        domain: b % 20 === 0 ? `company-${b}.com` : null,
        jobs: boardJobs,
        previous: { jobIds: new Set(boardJobs.slice(0, size - rand(3)).map((j) => j.jobId)), boardJobs: size },
        fetchedAt: '2026-12-01T06:00:00.000Z',
      });
      expect(Object.keys(row.departments).length).toBeLessThanOrEqual(ROLLUP_TOP_DEPARTMENTS);
      lines.push(JSON.stringify(row));
    }
    const bytes = gzipSync(`${lines.join('\n')}\n`).length;
    expect(bytes).toBeLessThan(1_000_000);
  });
});
