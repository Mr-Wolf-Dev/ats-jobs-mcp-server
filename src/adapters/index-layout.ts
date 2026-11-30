import { IndexManifestSchema, type IndexManifest } from '../domain/job-index.js';
import type { SlugIndex } from '../domain/slug-discovery.js';
import type { IndexStore } from '../ports/index-store.js';

/**
 * Layout of the `ats-index` key-value store:
 * - `SLUG_INDEX` / `SLUG_INDEX_PREVIOUS`: board directory from Common Crawl (+ seeds).
 * - `jobs.<version>.<nn>`: gzipped NDJSON shards of compact job records (no descriptions).
 * - `domains.<version>`: company domain -> `provider:slug` learned during that refresh.
 * - `MANIFEST`: pointer to the live generation, written last; `MANIFEST_PREVIOUS`: rollback.
 * - `MANIFEST_TRIAL`: report of the last partial (sample/provider) run, whose shards are deleted.
 * - `BOARD_HEALTH`: consecutive 404 count per board (3 = skipped until the next discovery).
 */
export const KEYS = {
  slugIndex: 'SLUG_INDEX',
  slugIndexPrevious: 'SLUG_INDEX_PREVIOUS',
  manifest: 'MANIFEST',
  manifestPrevious: 'MANIFEST_PREVIOUS',
  /** Manifest of the last partial (sample/provider-filtered) trial run; never served. */
  manifestTrial: 'MANIFEST_TRIAL',
  boardHealth: 'BOARD_HEALTH',
  /** Checkpoint of a running refresh (resume after a platform migration); deleted at the end. */
  refreshState: 'REFRESH_STATE',
} as const;

export const SHARD_PREFIX = 'jobs.';
export const DOMAINS_PREFIX = 'domains.';

export function shardKey(version: string, shard: number): string {
  return `${SHARD_PREFIX}${version}.${String(shard).padStart(2, '0')}`;
}

export function domainsKey(version: string): string {
  return `${DOMAINS_PREFIX}${version}`;
}

/** Version embedded in a `jobs.<version>.<nn>` or `domains.<version>` key. */
export function versionOfKey(key: string): string | null {
  const match = /^(?:jobs|domains)\.([0-9TZ]+)(?:\.\d+)?$/.exec(key);
  return match?.[1] ?? null;
}

export async function readManifest(store: IndexStore): Promise<IndexManifest | null> {
  const raw = await store.getJson<unknown>(KEYS.manifest);
  if (raw === null) return null;
  const parsed = IndexManifestSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function readSlugIndex(store: IndexStore): Promise<SlugIndex | null> {
  return store.getJson<SlugIndex>(KEYS.slugIndex);
}

/** Stores a new slug directory, keeping the previous one, and resets board health. */
export async function writeSlugIndex(store: IndexStore, index: SlugIndex): Promise<void> {
  const previous = await store.getJson<SlugIndex>(KEYS.slugIndex);
  if (previous) {
    await store.setJson(KEYS.slugIndexPrevious, previous);
  }
  await store.setJson(KEYS.slugIndex, index);
  await store.setJson(KEYS.boardHealth, {});
}
