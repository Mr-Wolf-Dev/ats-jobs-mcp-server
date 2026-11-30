import { describe, expect, it } from 'vitest';
import { runJobExtraction, type AtsBillingEvent } from '../../src/adapters/apify-actor.js';
import type { NormalizedJob } from '../../src/domain/job-schema.js';
import type { JobSource } from '../../src/ports/job-source.js';
import type { BillingMeter } from '../../src/shared/billing-meter.js';

const fakeSource: JobSource = {
  async fetchBoardJobs(target) {
    return [
      {
        jobId: `${target.provider}:${target.companySlug}:1`,
        provider: target.provider,
        companySlug: target.companySlug,
        companyName: target.companySlug,
        title: 'Senior AI Engineer',
        department: 'Engineering',
        location: 'Remote',
        workplaceType: 'remote',
        isRemote: true,
        employmentType: 'FullTime',
        seniority: 'senior',
        salaryMin: 180000,
        salaryMax: 240000,
        salaryCurrency: 'USD',
        postedAt: '2026-11-20',
        jobUrl: 'https://example.com/job/1',
        applyUrl: null,
        description: null,
      },
    ];
  },
};

describe('runJobExtraction (Batch Actor Flow)', () => {
  it('pushes normalized jobs and charges job-extracted PPE events', async () => {
    const pushed: NormalizedJob[] = [];
    const charges: Array<{ eventName: AtsBillingEvent; count: number }> = [];

    const billing: BillingMeter<AtsBillingEvent> = {
      async charge(eventName, count = 1) {
        charges.push({ eventName, count });
      },
    };

    const result = await runJobExtraction(
      {
        boards: ['greenhouse:stripe', 'ashby:openai'],
        remoteOnly: true,
        maxItems: 10,
      },
      {
        source: fakeSource,
        billing,
        pushData: async (items) => {
          pushed.push(...items);
        },
      },
    );

    expect(result).toHaveLength(2);
    expect(pushed).toHaveLength(2);
    expect(charges).toEqual([{ eventName: 'job-extracted', count: 2 }]);
  });

  it('does not push or charge when boards list is empty', async () => {
    const pushed: NormalizedJob[] = [];
    const charges: Array<{ eventName: AtsBillingEvent; count: number }> = [];

    const result = await runJobExtraction(
      { boards: [] },
      {
        source: fakeSource,
        billing: {
          async charge(eventName, count = 1) {
            charges.push({ eventName, count });
          },
        },
        pushData: async (items) => {
          pushed.push(...items);
        },
      },
    );

    expect(result).toEqual([]);
    expect(pushed).toEqual([]);
    expect(charges).toEqual([]);
  });
});

describe('runJobExtraction with companyDomains', () => {
  function jobFor(
    target: { provider: NormalizedJob['provider']; companySlug: string },
    id: number,
    postedAt: string,
  ): NormalizedJob {
    return {
      jobId: `${target.provider}:${target.companySlug}:${id}`,
      provider: target.provider,
      companySlug: target.companySlug,
      companyName: target.companySlug,
      title: id % 2 === 0 ? 'Account Executive' : 'Backend Engineer',
      department: 'Engineering',
      location: 'Remote',
      workplaceType: 'remote',
      isRemote: true,
      employmentType: null,
      seniority: 'unknown',
      salaryMin: null,
      salaryMax: null,
      salaryCurrency: null,
      postedAt,
      jobUrl: `https://example.com/${target.companySlug}/${id}`,
      applyUrl: null,
      description: null,
    };
  }

  // workable:huggingface has 3 jobs, recruitee:bunq has 2, everything else 404s
  const domainSource: JobSource = {
    async fetchBoardJobs(target) {
      const key = `${target.provider}:${target.companySlug}`;
      if (key === 'workable:huggingface') {
        return [1, 2, 3].map((i) => jobFor(target, i, `2026-11-2${i}`));
      }
      if (key === 'recruitee:bunq') {
        return [1, 2].map((i) => jobFor(target, i, `2026-11-1${i}`));
      }
      const { HttpStatusError } = await import('../../src/shared/http-client.js');
      throw new HttpStatusError(404, `https://ats.example/${key}`);
    },
  };

  function harness() {
    const pushes: NormalizedJob[][] = [];
    const charges: Array<{ eventName: AtsBillingEvent; count: number }> = [];
    const summaries: unknown[] = [];
    return {
      pushes,
      charges,
      summaries,
      deps: {
        source: domainSource,
        billing: {
          async charge(eventName: AtsBillingEvent, count = 1) {
            charges.push({ eventName, count });
          },
        },
        pushData: async (items: NormalizedJob[]) => {
          pushes.push(items);
        },
        setSummary: async (summary: unknown) => {
          summaries.push(summary);
        },
        log: () => undefined,
      },
    };
  }

  it('resolves domains, stamps resolvedBoard, and pushes + charges per company', async () => {
    const h = harness();

    const result = await runJobExtraction(
      { companyDomains: ['huggingface.co', 'careers.bunq.com', 'unknown-co.io'], maxItems: 100 },
      h.deps,
    );

    expect(result).toHaveLength(5);
    expect(h.pushes.map((batch) => batch.length).sort()).toEqual([2, 3]);
    expect(h.charges.map((c) => c.count).sort()).toEqual([2, 3]);
    expect(h.charges.every((c) => c.eventName === 'job-extracted')).toBe(true);

    const hf = result.find((j) => j.provider === 'workable');
    expect(hf).toMatchObject({
      companyDomain: 'huggingface.co',
      resolvedBoard: 'workable:huggingface',
    });

    expect(h.summaries).toHaveLength(1);
    expect(h.summaries[0]).toMatchObject({
      resolved: expect.arrayContaining([
        expect.objectContaining({
          domain: 'huggingface.co',
          board: 'workable:huggingface',
          jobs: 3,
        }),
        expect.objectContaining({ domain: 'careers.bunq.com', board: 'recruitee:bunq', jobs: 2 }),
      ]),
      unresolved: [expect.objectContaining({ domain: 'unknown-co.io' })],
    });
  });

  it('never charges for unresolved or invalid domains', async () => {
    const h = harness();

    const result = await runJobExtraction(
      { companyDomains: ['unknown-co.io', 'not a domain'] },
      h.deps,
    );

    expect(result).toEqual([]);
    expect(h.pushes).toEqual([]);
    expect(h.charges).toEqual([]);
    expect(h.summaries[0]).toMatchObject({
      unresolved: [
        expect.objectContaining({ domain: 'unknown-co.io' }),
        expect.objectContaining({
          domain: 'not a domain',
          reason: expect.stringMatching(/invalid domain/i),
        }),
      ],
    });
  });

  it('applies filters and a global maxItems budget across boards and domains', async () => {
    const h = harness();

    const result = await runJobExtraction(
      {
        boards: ['workable:huggingface'],
        companyDomains: ['huggingface.co', 'bunq.com'],
        keywords: ['backend'],
        maxItems: 3,
      },
      h.deps,
    );

    // boards path: 2 backend jobs from huggingface; domain huggingface.co duplicates are skipped;
    // bunq contributes 1 backend job and the budget stops there
    expect(result.map((j) => j.jobId)).toEqual([
      'workable:huggingface:3',
      'workable:huggingface:1',
      'recruitee:bunq:1',
    ]);
    expect(h.charges.reduce((sum, c) => sum + c.count, 0)).toBe(3);
  });
});

describe('runJobExtraction companyDomains ordering', () => {
  it('allocates the maxItems budget in input order even when a later company resolves first', async () => {
    const mk = (provider: NormalizedJob['provider'], slug: string, n: number): NormalizedJob[] =>
      Array.from({ length: n }, (_, i) => ({
        jobId: `${provider}:${slug}:${i}`,
        provider,
        companySlug: slug,
        companyName: slug,
        title: 'Engineer',
        department: null,
        location: 'Remote',
        workplaceType: 'remote' as const,
        isRemote: true,
        employmentType: null,
        seniority: 'unknown' as const,
        salaryMin: null,
        salaryMax: null,
        salaryCurrency: null,
        postedAt: '2026-11-20',
        jobUrl: `https://example.com/${slug}/${i}`,
        applyUrl: null,
        description: null,
      }));
    const slowFirst: JobSource = {
      async fetchBoardJobs(target) {
        if (target.provider === 'greenhouse' && target.companySlug === 'slow') {
          await new Promise((r) => setTimeout(r, 50));
          return mk('greenhouse', 'slow', 4);
        }
        if (target.provider === 'greenhouse' && target.companySlug === 'fast') {
          return mk('greenhouse', 'fast', 4);
        }
        const { HttpStatusError } = await import('../../src/shared/http-client.js');
        throw new HttpStatusError(404, 'https://ats.example');
      },
    };
    const pushed: NormalizedJob[][] = [];
    const summaries: Array<{ skipped: string[] }> = [];

    await runJobExtraction(
      { companyDomains: ['slow.com', 'fast.com', 'late.com'], maxItems: 5 },
      {
        source: slowFirst,
        billing: { async charge() {} },
        pushData: async (items) => {
          pushed.push(items);
        },
        log: () => undefined,
        setSummary: async (summary) => {
          summaries.push(summary);
        },
      },
    );

    expect(summaries[0]?.skipped).toEqual(['late.com']);
    expect(pushed.map((b) => [b[0]?.companySlug, b.length])).toEqual([
      ['slow', 4],
      ['fast', 1],
    ]);
  });
});
