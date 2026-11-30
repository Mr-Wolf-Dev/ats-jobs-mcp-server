import type { IndexStore } from '../ports/index-store.js';

/** In-memory IndexStore for tests and local experiments. */
export class MemoryIndexStore implements IndexStore {
  readonly records = new Map<string, { value: unknown; contentType: string }>();

  async getJson<T>(key: string): Promise<T | null> {
    const record = this.records.get(key);
    return record ? (structuredClone(record.value) as T) : null;
  }

  async setJson(key: string, value: unknown): Promise<void> {
    this.records.set(key, { value: structuredClone(value), contentType: 'application/json' });
  }

  async getBinary(key: string): Promise<Uint8Array | null> {
    const record = this.records.get(key);
    return record ? (record.value as Uint8Array) : null;
  }

  async setBinary(key: string, value: Uint8Array, contentType: string): Promise<void> {
    this.records.set(key, { value: new Uint8Array(value), contentType });
  }

  async listKeys(prefix: string): Promise<string[]> {
    return [...this.records.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  async delete(key: string): Promise<void> {
    this.records.delete(key);
  }
}
