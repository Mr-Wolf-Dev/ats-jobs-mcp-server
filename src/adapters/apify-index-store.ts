import { Actor, ApifyClient } from 'apify';
import type { KeyValueStoreClient } from 'apify-client';
import type { IndexStore } from '../ports/index-store.js';

/** Default name of the owner's index store (local runs and owner refreshes). */
export const DEFAULT_INDEX_STORE = 'ats-index';

class ApifyClientIndexStore implements IndexStore {
  constructor(private readonly kv: KeyValueStoreClient) {}

  async getJson<T>(key: string): Promise<T | null> {
    const record = await this.kv.getRecord(key);
    return record ? (record.value as T) : null;
  }

  async setJson(key: string, value: unknown): Promise<void> {
    await this.kv.setRecord({ key, value: value as never, contentType: 'application/json; charset=utf-8' });
  }

  async getBinary(key: string): Promise<Uint8Array | null> {
    const record = await this.kv.getRecord(key, { buffer: true });
    return record ? new Uint8Array(record.value) : null;
  }

  async setBinary(key: string, value: Uint8Array, contentType: string): Promise<void> {
    await this.kv.setRecord({ key, value: Buffer.from(value) as never, contentType });
  }

  async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    for await (const item of this.kv.listKeys({ prefix })) {
      keys.push(item.key);
    }
    return keys;
  }

  async delete(key: string): Promise<void> {
    await this.kv.deleteRecord(key);
  }
}

class LocalIndexStore implements IndexStore {
  constructor(private readonly kv: Awaited<ReturnType<typeof Actor.openKeyValueStore>>) {}

  async getJson<T>(key: string): Promise<T | null> {
    return (await this.kv.getValue<T>(key)) ?? null;
  }

  async setJson(key: string, value: unknown): Promise<void> {
    await this.kv.setValue(key, value);
  }

  async getBinary(key: string): Promise<Uint8Array | null> {
    const value = await this.kv.getValue<Buffer>(key);
    return value ? new Uint8Array(value) : null;
  }

  async setBinary(key: string, value: Uint8Array, contentType: string): Promise<void> {
    await this.kv.setValue(key, Buffer.from(value), { contentType });
  }

  async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    await this.kv.forEachKey((key) => {
      if (key.startsWith(prefix)) keys.push(key);
    });
    return keys;
  }

  async delete(key: string): Promise<void> {
    await this.kv.setValue(key, null);
  }
}

/**
 * Wraps a store so that its errors never carry the store ID or reference: with "anyone with ID
 * can read" access the ID is the only secret protecting the index, and apify-client error
 * messages contain request URLs (`/key-value-stores/<ID>/records/...`) that would otherwise reach
 * logs, the SUMMARY record, MCP responses or the run's failure message.
 */
export function redactingIndexStore(store: IndexStore, secrets: ReadonlyArray<string | undefined>): IndexStore {
  const hidden = secrets.filter((s): s is string => typeof s === 'string' && s.length >= 4);
  const redact = (err: unknown): Error => {
    let message = err instanceof Error ? err.message : String(err);
    for (const secret of hidden) message = message.split(secret).join('[index store]');
    // Belt and braces: any store/dataset ID in an Apify API URL.
    message = message.replace(/(key-value-stores|datasets)\/[^/\s?#'"]+/g, '$1/[index store]');
    return new Error(message);
  };
  const guard =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        return await fn(...args);
      } catch (err) {
        throw redact(err);
      }
    };
  return {
    getJson: guard((key: string) => store.getJson(key)),
    setJson: guard((key: string, value: unknown) => store.setJson(key, value)),
    getBinary: guard((key: string) => store.getBinary(key)),
    setBinary: guard((key: string, value: Uint8Array, contentType: string) => store.setBinary(key, value, contentType)),
    listKeys: guard((prefix: string) => store.listKeys(prefix)),
    delete: guard((key: string) => store.delete(key)),
  } as IndexStore;
}

/** Read-only view that reports an empty index (used when no store is configured). */
const EMPTY_STORE: IndexStore = {
  getJson: async () => null,
  setJson: async () => {
    throw new Error('index store not configured');
  },
  getBinary: async () => null,
  setBinary: async () => {
    throw new Error('index store not configured');
  },
  listKeys: async () => [],
  delete: async () => {
    throw new Error('index store not configured');
  },
};

/**
 * Opens the job index store.
 * - Locally: the named store `ats-index` (or `ATS_INDEX_STORE`) in local storage.
 * - On Apify, reading: the store given by `ATS_INDEX_STORE` (store ID or `username~ats-index`),
 *   accessed through the API without ever creating a store in the caller's account. User runs
 *   can read it only when its general access is "anyone with ID can read". Without the env var
 *   the index is reported as missing.
 * - On Apify, `writable` (owner refresh only): the same store, created by name if absent.
 */
export async function openApifyIndexStore(options: { writable?: boolean } = {}): Promise<IndexStore> {
  const ref = process.env.ATS_INDEX_STORE?.trim();
  if (!Actor.isAtHome()) {
    return redactingIndexStore(new LocalIndexStore(await Actor.openKeyValueStore(ref || DEFAULT_INDEX_STORE)), [ref]);
  }
  const client = Actor.newClient();
  if (ref) {
    const existing = await client.keyValueStore(ref).get().catch(() => undefined);
    if (existing) {
      return redactingIndexStore(new ApifyClientIndexStore(client.keyValueStore(existing.id)), [ref, existing.id]);
    }
    if (!options.writable) {
      // User runs have a LIMITED_PERMISSIONS token scoped to their own storages: read the
      // owner's store anonymously (works when its general access is "anyone with ID can read").
      const anonymous = new ApifyClient({});
      const shared = await anonymous.keyValueStore(ref).get().catch(() => undefined);
      if (shared) {
        return redactingIndexStore(new ApifyClientIndexStore(anonymous.keyValueStore(shared.id)), [ref, shared.id]);
      }
    }
  }
  if (options.writable) {
    const created = await client.keyValueStores().getOrCreate(ref || DEFAULT_INDEX_STORE);
    return redactingIndexStore(new ApifyClientIndexStore(client.keyValueStore(created.id)), [ref, created.id]);
  }
  return EMPTY_STORE;
}
