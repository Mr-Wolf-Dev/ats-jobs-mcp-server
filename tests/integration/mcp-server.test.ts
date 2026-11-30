import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AtsBillingEvent } from '../../src/adapters/apify-actor.js';
import { createAtsMcpHttpServer } from '../../src/adapters/mcp-server.js';
import type { JobSource } from '../../src/ports/job-source.js';
import type { BillingMeter } from '../../src/shared/billing-meter.js';

const fakeSource: JobSource = {
  async fetchBoardJobs(target) {
    if (target.companySlug === 'openai') {
      return [
        {
          jobId: 'ashby:openai:1',
          provider: 'ashby',
          companySlug: 'openai',
          companyName: 'Openai',
          title: 'Staff AI Engineer',
          department: 'Engineering',
          location: 'San Francisco',
          workplaceType: 'remote',
          isRemote: true,
          employmentType: 'FullTime',
          seniority: 'staff',
          salaryMin: 250000,
          salaryMax: 350000,
          salaryCurrency: 'USD',
          postedAt: '2026-11-22',
          jobUrl: 'https://jobs.ashbyhq.com/openai/1',
          applyUrl: null,
          description: null,
        },
      ];
    }

    return [
      {
        jobId: 'greenhouse:stripe:2',
        provider: 'greenhouse',
        companySlug: 'stripe',
        companyName: 'Stripe',
        title: 'Head of Enterprise Sales',
        department: 'Sales',
        location: 'New York',
        workplaceType: 'hybrid',
        isRemote: false,
        employmentType: 'FullTime',
        seniority: 'executive',
        salaryMin: null,
        salaryMax: null,
        salaryCurrency: null,
        postedAt: '2026-11-21',
        jobUrl: 'https://stripe.com/jobs/2',
        applyUrl: null,
        description: null,
      },
    ];
  },
};

describe('createAtsMcpHttpServer', () => {
  const charges: Array<{ eventName: AtsBillingEvent; count: number }> = [];
  const billing: BillingMeter<AtsBillingEvent> = {
    async charge(eventName, count = 1) {
      charges.push({ eventName, count });
    },
  };

  let baseUrl = '';
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    const server = createAtsMcpHttpServer({
      source: fakeSource,
      billing,
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
  });

  afterAll(async () => {
    await closeServer();
  });

  it('responds 200 on GET /health', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'ok',
      service: 'ats-jobs-mcp-server',
    });
  });

  it('exposes search_ats_jobs, get_company_jobs, detect_hiring_signals, search_jobs_index and search_hiring_companies and charges mcp-query', async () => {
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    await client.connect(transport);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'detect_hiring_signals',
      'get_company_jobs',
      'search_ats_jobs',
      'search_hiring_companies',
      'search_jobs_index',
    ]);

    const searchRes = await client.callTool({
      name: 'search_ats_jobs',
      arguments: {
        boards: ['ashby:openai', 'greenhouse:stripe'],
        remoteOnly: true,
      },
    });
    const searchParsed = JSON.parse(
      (searchRes.content as Array<{ type: string; text: string }>)[0]?.text ?? '',
    ) as { count: number; jobs: Array<{ jobId: string }> };
    expect(searchParsed.count).toBe(1);
    expect(searchParsed.jobs[0]?.jobId).toBe('ashby:openai:1');

    const companyRes = await client.callTool({
      name: 'get_company_jobs',
      arguments: { board: 'greenhouse:stripe' },
    });
    const companyParsed = JSON.parse(
      (companyRes.content as Array<{ type: string; text: string }>)[0]?.text ?? '',
    ) as { count: number; jobs: Array<{ title: string }> };
    expect(companyParsed.count).toBe(1);
    expect(companyParsed.jobs[0]?.title).toBe('Head of Enterprise Sales');

    const signalsRes = await client.callTool({
      name: 'detect_hiring_signals',
      arguments: { boards: ['ashby:openai', 'greenhouse:stripe'] },
    });
    const signalsParsed = JSON.parse(
      (signalsRes.content as Array<{ type: string; text: string }>)[0]?.text ?? '',
    ) as { signals: { totalJobs: number; remoteJobs: number; salaryDisclosedJobs: number } };
    expect(signalsParsed.signals.totalJobs).toBe(2);
    expect(signalsParsed.signals.remoteJobs).toBe(1);
    expect(signalsParsed.signals.salaryDisclosedJobs).toBe(1);

    expect(charges).toEqual([
      { eventName: 'mcp-query', count: 1 },
      { eventName: 'mcp-query', count: 1 },
      { eventName: 'mcp-query', count: 1 },
    ]);

    await transport.close();
  });
});

describe('MCP tools with companyDomains', () => {
  const charges: Array<{ eventName: AtsBillingEvent; count: number }> = [];
  const domainSource: JobSource = {
    async fetchBoardJobs(target) {
      if (target.provider === 'ashby' && target.companySlug === 'acme') {
        return [
          {
            jobId: 'ashby:acme:9',
            provider: 'ashby',
            companySlug: 'acme',
            companyName: 'Acme',
            title: 'Founding Engineer',
            department: 'Engineering',
            location: 'Remote',
            workplaceType: 'remote',
            isRemote: true,
            employmentType: null,
            seniority: 'unknown',
            salaryMin: null,
            salaryMax: null,
            salaryCurrency: null,
            postedAt: '2026-11-25',
            jobUrl: 'https://jobs.ashbyhq.com/acme/9',
            applyUrl: null,
            description: null,
          },
        ];
      }
      const { HttpStatusError } = await import('../../src/shared/http-client.js');
      throw new HttpStatusError(404, 'https://ats.example');
    },
  };

  let baseUrl = '';
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    const server = createAtsMcpHttpServer({
      source: domainSource,
      billing: {
        async charge(eventName, count = 1) {
          charges.push({ eventName, count });
        },
      },
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
  });

  afterAll(async () => {
    await closeServer();
  });

  it('search_ats_jobs and detect_hiring_signals accept companyDomains and report resolution', async () => {
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    await client.connect(transport);

    const searchRes = await client.callTool({
      name: 'search_ats_jobs',
      arguments: { companyDomains: ['acme.com', 'ghost.io'] },
    });
    const parsed = JSON.parse(
      (searchRes.content as Array<{ type: string; text: string }>)[0]?.text ?? '',
    ) as {
      count: number;
      jobs: Array<{ jobId: string; resolvedBoard?: string; companyDomain?: string }>;
      resolvedCompanies: Array<{ domain: string; board: string }>;
      unresolvedCompanies: Array<{ domain: string }>;
    };
    expect(parsed.count).toBe(1);
    expect(parsed.jobs[0]).toMatchObject({ jobId: 'ashby:acme:9', resolvedBoard: 'ashby:acme', companyDomain: 'acme.com' });
    expect(parsed.resolvedCompanies).toEqual([expect.objectContaining({ domain: 'acme.com', board: 'ashby:acme' })]);
    expect(parsed.unresolvedCompanies).toEqual([expect.objectContaining({ domain: 'ghost.io' })]);

    const signalsRes = await client.callTool({
      name: 'detect_hiring_signals',
      arguments: { companyDomains: ['acme.com'] },
    });
    const signals = JSON.parse(
      (signalsRes.content as Array<{ type: string; text: string }>)[0]?.text ?? '',
    ) as { signals: { totalJobs: number } };
    expect(signals.signals.totalJobs).toBe(1);

    const emptyRes = await client.callTool({ name: 'search_ats_jobs', arguments: {} });
    expect(emptyRes.isError).toBe(true);

    expect(charges).toEqual([
      { eventName: 'mcp-query', count: 1 },
      { eventName: 'mcp-query', count: 1 },
    ]);

    await transport.close();
  });
});

describe('MCP search_jobs_index', () => {
  it('searches the shared index (limit <= 25, no descriptions by default) and charges mcp-query', async () => {
    const { MemoryIndexStore } = await import('../../src/adapters/memory-index-store.js');
    const { writeSlugIndex } = await import('../../src/adapters/index-layout.js');
    const { refreshJobIndex } = await import('../../src/adapters/index-refresh.js');
    const { KvJobIndex } = await import('../../src/adapters/index-search.js');
    const { SlugIndexAccumulator } = await import('../../src/domain/slug-discovery.js');

    const store = new MemoryIndexStore();
    const acc = new SlugIndexAccumulator();
    acc.addBoard({ provider: 'ashby', companySlug: 'openai' });
    acc.addBoard({ provider: 'greenhouse', companySlug: 'stripe' });
    await writeSlugIndex(store, acc.toIndex({ createdAt: new Date().toISOString(), collections: [], failedPages: [] }));
    await refreshJobIndex(store, fakeSource, { shardCount: 4 });

    const charges: Array<{ eventName: AtsBillingEvent; count: number }> = [];
    const server = createAtsMcpHttpServer({
      source: fakeSource,
      billing: {
        async charge(eventName, count = 1) {
          charges.push({ eventName, count });
        },
      },
      index: new KvJobIndex(store),
    });
    const url = await new Promise<string>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    });

    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
    await client.connect(transport);

    const res = await client.callTool({
      name: 'search_jobs_index',
      arguments: { keywords: ['engineer'], limit: 5 },
    });
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? '') as {
      count: number;
      jobs: Array<{ jobId: string; description: unknown; indexUpdatedAt: string }>;
      index: { version: string; stale: boolean };
    };
    expect(parsed.count).toBe(1);
    expect(parsed.jobs[0]).toMatchObject({ jobId: 'ashby:openai:1', description: null });
    expect(parsed.jobs[0]?.indexUpdatedAt).toBeTruthy();
    expect(parsed.index.stale).toBe(false);

    const tooMany = await client.callTool({ name: 'search_jobs_index', arguments: { limit: 26 } });
    expect(tooMany.isError).toBe(true);

    expect(charges).toEqual([{ eventName: 'mcp-query', count: 1 }]);
    await transport.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('returns an error and does not charge when the index is missing', async () => {
    const charges: unknown[] = [];
    const server = createAtsMcpHttpServer({
      source: fakeSource,
      billing: {
        async charge(eventName, count = 1) {
          charges.push({ eventName, count });
        },
      },
    });
    const url = await new Promise<string>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    });
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
    await client.connect(transport);
    const res = await client.callTool({ name: 'search_jobs_index', arguments: { keywords: ['x'] } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/not been built/);
    expect(charges).toEqual([]);
    await transport.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('returns an "unavailable" error and does not charge when the index layout is unknown', async () => {
    const { MemoryIndexStore } = await import('../../src/adapters/memory-index-store.js');
    const { KEYS } = await import('../../src/adapters/index-layout.js');
    const { KvJobIndex } = await import('../../src/adapters/index-search.js');
    const store = new MemoryIndexStore();
    await store.setJson(KEYS.manifest, { schema: 2, schemaVersion: '2.0' });
    const charges: unknown[] = [];
    const server = createAtsMcpHttpServer({
      source: fakeSource,
      billing: {
        async charge(eventName, count = 1) {
          charges.push({ eventName, count });
        },
      },
      index: new KvJobIndex(store),
    });
    const url = await new Promise<string>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    });
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
    await client.connect(transport);
    const res = await client.callTool({ name: 'search_jobs_index', arguments: { keywords: ['x'] } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/unavailable/);
    expect(charges).toEqual([]);
    await transport.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

describe('MCP search_hiring_companies', () => {
  it('returns one record per company from the index (limit <= 25) and charges one mcp-query', async () => {
    const { MemoryIndexStore } = await import('../../src/adapters/memory-index-store.js');
    const { writeSlugIndex } = await import('../../src/adapters/index-layout.js');
    const { refreshJobIndex } = await import('../../src/adapters/index-refresh.js');
    const { KvJobIndex } = await import('../../src/adapters/index-search.js');
    const { SlugIndexAccumulator } = await import('../../src/domain/slug-discovery.js');

    const store = new MemoryIndexStore();
    const acc = new SlugIndexAccumulator();
    acc.addBoard({ provider: 'ashby', companySlug: 'openai' });
    acc.addBoard({ provider: 'greenhouse', companySlug: 'stripe' });
    await writeSlugIndex(store, acc.toIndex({ createdAt: new Date().toISOString(), collections: [], failedPages: [] }));
    await refreshJobIndex(store, fakeSource, { shardCount: 4 });

    const charges: Array<{ eventName: AtsBillingEvent; count: number }> = [];
    const server = createAtsMcpHttpServer({
      source: fakeSource,
      billing: {
        async charge(eventName, count = 1) {
          charges.push({ eventName, count });
        },
      },
      index: new KvJobIndex(store),
    });
    const url = await new Promise<string>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    });
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
    await client.connect(transport);

    const res = await client.callTool({
      name: 'search_hiring_companies',
      arguments: { departments: ['sales'], limit: 5 },
    });
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? '') as {
      count: number;
      matched: number;
      companies: Array<{ board: string; openJobs: number; careersUrl: string }>;
      index: { version: string; stale: boolean };
    };
    expect(parsed.count).toBe(1);
    expect(parsed.companies[0]).toMatchObject({ board: 'greenhouse:stripe', openJobs: 1, careersUrl: 'https://job-boards.greenhouse.io/stripe' });
    expect(parsed.index.stale).toBe(false);

    const tooMany = await client.callTool({ name: 'search_hiring_companies', arguments: { limit: 26 } });
    expect(tooMany.isError).toBe(true);
    const unknownSort = await client.callTool({ name: 'search_hiring_companies', arguments: { sortBy: 'velocity' } });
    expect(unknownSort.isError).toBe(true);

    expect(charges).toEqual([{ eventName: 'mcp-query', count: 1 }]);
    await transport.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('returns an error and charges nothing without an index', async () => {
    const charges: unknown[] = [];
    const server = createAtsMcpHttpServer({
      source: fakeSource,
      billing: {
        async charge(eventName, count = 1) {
          charges.push({ eventName, count });
        },
      },
    });
    const url = await new Promise<string>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    });
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`));
    await client.connect(transport);
    const res = await client.callTool({ name: 'search_hiring_companies', arguments: {} });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/not been built/);
    expect(charges).toEqual([]);
    await transport.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
