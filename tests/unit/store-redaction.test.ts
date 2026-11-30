import { describe, expect, it } from 'vitest';
import { runActor } from '../../src/adapters/apify-actor.js';
import { redactingIndexStore } from '../../src/adapters/apify-index-store.js';
import { KvJobIndex } from '../../src/adapters/index-search.js';
import type { IndexStore } from '../../src/ports/index-store.js';

/** The store ID is the only secret protecting the index: it must never reach any output. */
const STORE_ID = 'Ab12Cd34Ef56Gh78i';

function failingStore(): IndexStore {
  const fail = async (): Promise<never> => {
    throw new Error(`Request failed: GET https://api.apify.com/v2/key-value-stores/${STORE_ID}/records/MANIFEST (503)`);
  };
  return { getJson: fail, setJson: fail, getBinary: fail, setBinary: fail, listKeys: fail, delete: fail };
}

describe('store ID redaction', () => {
  it('strips the store ID (and the configured reference) from every store error', async () => {
    const store = redactingIndexStore(failingStore(), [STORE_ID, 'mr.wolf~ats-index']);
    for (const call of [
      () => store.getJson('MANIFEST'),
      () => store.getBinary('jobs.x.00'),
      () => store.setJson('k', 1),
      () => store.setBinary('k', new Uint8Array(), 'application/gzip'),
      () => store.listKeys('jobs.'),
      () => store.delete('k'),
    ]) {
      const err = await call().then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toMatch(/\[index store\]/);
      expect(err?.message).not.toContain(STORE_ID);
    }
  });

  it('never echoes a store error into the search warning, logs, SUMMARY or results', async () => {
    const output: string[] = [];
    let thrown: unknown = null;
    try {
      await runActor(
        { mode: 'search', keywords: ['rust'] },
        {
          source: { fetchBoardJobs: async () => [] },
          billing: { charge: async () => undefined },
          index: new KvJobIndex(failingStore()),
          pushData: async (items) => void output.push(JSON.stringify(items)),
          setSummary: async (s) => void output.push(JSON.stringify(s)),
          log: (m) => void output.push(m),
        },
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeNull();
    expect(output.join('\n')).toMatch(/unavailable/);
    expect(output.join('\n')).not.toContain(STORE_ID);
  });
});
