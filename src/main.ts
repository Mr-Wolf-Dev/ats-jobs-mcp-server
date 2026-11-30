import { pathToFileURL } from 'node:url';
import { runActorBatch, type AtsBillingEvent } from './adapters/apify-actor.js';
import { openApifyIndexStore } from './adapters/apify-index-store.js';
import { KvJobIndex } from './adapters/index-search.js';
import { MemoryIndexStore } from './adapters/memory-index-store.js';
import { AtsHttpClient } from './adapters/ats-http-client.js';
import { createConfiguredMcpServer, createAtsMcpHttpServer } from './adapters/mcp-server.js';
import { runDualModeActor } from './shared/actor-runner.js';
import { createApifyBillingMeter } from './shared/billing-meter.js';

export async function main(): Promise<void> {
  const source = new AtsHttpClient();
  const billing = createApifyBillingMeter<AtsBillingEvent>();

  // Lazily opened shared index for MCP (Standby/stdio); batch runs open it per mode.
  let indexPromise: Promise<KvJobIndex> | undefined;
  const lazyIndex = {
    get: () =>
      (indexPromise ??= openApifyIndexStore()
        .then((store) => new KvJobIndex(store))
        .catch(() => new KvJobIndex(new MemoryIndexStore()))),
    readManifest: async () => (await lazyIndex.get()).readManifest(),
    readShard: async function* (key: string) {
      yield* (await lazyIndex.get()).readShard(key);
    },
    lookupDomain: async (domain: string) => (await lazyIndex.get()).lookupDomain(domain),
    readDomainMap: async () => (await lazyIndex.get()).readDomainMap(),
  };

  await runDualModeActor({
    runBatch: () => runActorBatch(source, billing),
    createMcpServer: () => createAtsMcpHttpServer({ source, billing, index: lazyIndex }),
    createStdioMcpServer: () => createConfiguredMcpServer({ source, billing, index: lazyIndex }),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
