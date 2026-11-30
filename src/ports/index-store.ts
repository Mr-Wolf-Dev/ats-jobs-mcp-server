/**
 * Key-value storage of the job index (Apify named key-value store `ats-index` in production,
 * an in-memory map in tests). Keys follow Apify rules: `[a-zA-Z0-9!\-_.'()]{1,256}`.
 */
export interface IndexStore {
  getJson<T>(key: string): Promise<T | null>;
  setJson(key: string, value: unknown): Promise<void>;
  getBinary(key: string): Promise<Uint8Array | null>;
  setBinary(key: string, value: Uint8Array, contentType: string): Promise<void>;
  /** Keys starting with `prefix`. */
  listKeys(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
}
