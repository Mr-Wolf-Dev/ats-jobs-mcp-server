import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  parsePersonioXml,
  parseRecruiteeResponse,
  parseTeamtailorRss,
  parseWorkableResponse,
} from '../../src/domain/ats-parsers-extra.js';
import { NormalizedJobSchema } from '../../src/domain/job-schema.js';

const fixture = (name: string): string =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

describe('parseWorkableResponse (widget API v1)', () => {
  const payload = JSON.parse(fixture('workable-widget.json')) as unknown;

  it('normalizes widget jobs with company name, remote flag and apply URL', () => {
    const jobs = parseWorkableResponse(payload, 'huggingface', false);

    expect(jobs).toHaveLength(2);
    const first = jobs[0];
    expect(first).toMatchObject({
      jobId: 'workable:huggingface:81B46579FE',
      provider: 'workable',
      companySlug: 'huggingface',
      companyName: 'Hugging Face',
      title: 'Open-Source Machine Learning Engineer - EMEA Remote',
      department: 'Open Source',
      location: 'Paris, Île-de-France, France',
      workplaceType: 'remote',
      isRemote: true,
      employmentType: 'Full-time',
      postedAt: '2026-05-29',
      jobUrl: 'https://apply.workable.com/j/81B46579FE',
      applyUrl: 'https://apply.workable.com/j/81B46579FE/apply',
      description: null,
    });
    expect(jobs[1]?.isRemote).toBe(false);
    for (const job of jobs) {
      expect(NormalizedJobSchema.safeParse(job).success).toBe(true);
    }
  });

  it('extracts salary from the description only when details are requested', () => {
    const withDesc = parseWorkableResponse(payload, 'huggingface', true);
    expect(withDesc[0]?.description).toContain('Hugging Face');
    expect(withDesc[0]?.description).not.toContain('<p>');
    expect(withDesc[0]).toMatchObject({
      salaryMin: 90000,
      salaryMax: 120000,
      salaryCurrency: 'EUR',
    });
  });

  it('returns [] for malformed payloads', () => {
    expect(parseWorkableResponse(null, 'x', false)).toEqual([]);
    expect(parseWorkableResponse({ jobs: 'nope' }, 'x', false)).toEqual([]);
  });
});

describe('parseRecruiteeResponse (careers site API)', () => {
  const payload = JSON.parse(fixture('recruitee-offers.json')) as unknown;

  it('normalizes offers with workplace flags, seniority code and structured salary', () => {
    const jobs = parseRecruiteeResponse(payload, 'bunq', false);

    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({
      jobId: 'recruitee:bunq:2837107',
      provider: 'recruitee',
      companyName: 'bunq',
      title: 'Compliance Agent (Legal Account Restriction)',
      department: 'Support & Operations',
      location: 'İstanbul, İstanbul, Türkiye',
      workplaceType: 'hybrid',
      isRemote: false,
      employmentType: 'Full-time (fixed term)',
      seniority: 'mid',
      salaryMin: null,
      salaryMax: null,
      salaryCurrency: null,
      postedAt: '2026-11-24',
      jobUrl: 'https://careers.bunq.com/o/compliance-agent-legal-account-restriction-3',
      applyUrl: 'https://careers.bunq.com/o/compliance-agent-legal-account-restriction-3/c/new',
      description: null,
    });
    expect(jobs[1]).toMatchObject({
      workplaceType: 'remote',
      isRemote: true,
      employmentType: 'Full-time',
      seniority: 'senior',
      salaryMin: 4000,
      salaryMax: 5500,
      salaryCurrency: 'EUR',
      salaryPeriod: 'monthly',
      postedAt: '2026-11-18',
    });
    for (const job of jobs) {
      expect(NormalizedJobSchema.safeParse(job).success).toBe(true);
    }
  });

  it('includes plain-text description and requirements when requested', () => {
    const jobs = parseRecruiteeResponse(payload, 'bunq', true);
    expect(jobs[0]?.description).toMatch(/legal claim/);
    expect(jobs[0]?.description).not.toContain('<');
  });
});

describe('parsePersonioXml (career page XML feed)', () => {
  const xml = fixture('personio.xml');

  it('normalizes positions with offices, salary, schedule and a built job URL', () => {
    const jobs = parsePersonioXml(xml, '1komma5grad', false);

    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({
      jobId: 'personio:1komma5grad:2712319',
      provider: 'personio',
      companyName: '1KOMMA5° Münster GmbH',
      title:
        'Assistenz der Geschäftsführung / Chief of Staff (m/w/d) - Fokus Recht, Fuhrpark & Finanzen',
      department: 'Management',
      location: 'Münster',
      employmentType: 'permanent, full-time',
      salaryMin: 36000,
      salaryMax: 50000,
      salaryCurrency: 'EUR',
      salaryPeriod: 'yearly',
      postedAt: '2026-07-14',
      jobUrl: 'https://1komma5grad.jobs.personio.de/job/2712319',
      applyUrl: 'https://1komma5grad.jobs.personio.de/job/2712319#apply',
      description: null,
    });
    expect(jobs[1]).toMatchObject({
      title: '(Junior) SEO & AI Marketing Manager (m/w/d)',
      location: 'Berlin; Berlin (Remote)',
      workplaceType: 'remote',
      isRemote: true,
      // title rules win over the feed's "entry-level": "Manager" maps to lead
      seniority: 'lead',
      salaryMin: null,
    });
    for (const job of jobs) {
      expect(NormalizedJobSchema.safeParse(job).success).toBe(true);
    }
  });

  it('joins CDATA job description sections into plain text when requested', () => {
    const jobs = parsePersonioXml(xml, '1komma5grad', true);
    expect(jobs[0]?.description).toContain('Deine Position:');
    expect(jobs[0]?.description).toContain('Heartbeat');
    expect(jobs[0]?.description).not.toContain('<strong>');
  });

  it('returns [] for an empty feed or non-XML input', () => {
    expect(parsePersonioXml('<workzag-jobs></workzag-jobs>', 'tado', false)).toEqual([]);
    expect(parsePersonioXml('<!DOCTYPE html><html></html>', 'x', false)).toEqual([]);
  });
});

describe('parseTeamtailorRss (career site RSS)', () => {
  const xml = fixture('teamtailor.rss');

  it('normalizes items with remoteStatus, namespaced locations and department', () => {
    const jobs = parseTeamtailorRss(xml, 'oatly', false);

    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({
      jobId: 'teamtailor:oatly:475afc42-ef72-4fdb-8c9c-1d4621bd04ab',
      provider: 'teamtailor',
      companySlug: 'oatly',
      companyName: 'Oatly AB',
      title: 'Manager, Supply Planner',
      department: 'Supply Chain',
      location: 'United States - Remote',
      workplaceType: 'remote',
      isRemote: true,
      employmentType: null,
      seniority: 'lead',
      postedAt: '2026-11-12',
      jobUrl: 'https://careers.oatly.com/jobs/8712818-manager-supply-planner',
      applyUrl: 'https://careers.oatly.com/jobs/8712818-manager-supply-planner',
      description: null,
    });
    expect(jobs[1]).toMatchObject({
      location: 'Malmö HQ, Sweden',
      workplaceType: 'onsite',
      isRemote: false,
      department: 'People',
    });
    for (const job of jobs) {
      expect(NormalizedJobSchema.safeParse(job).success).toBe(true);
    }
  });

  it('decodes the escaped HTML description when requested', () => {
    const jobs = parseTeamtailorRss(xml, 'oatly', true);
    expect(jobs[0]?.description).toMatch(/^Hello, potential future Oatly employee/);
    expect(jobs[0]?.description).not.toContain('<p>');
  });
});
