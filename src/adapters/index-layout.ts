import {
  IndexManifestSchema,
  SUPPORTED_SCHEMA_MAJOR,
  manifestSchemaVersion,
  type IndexManifest,
} from '../domain/job-index.js';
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
 * - `rollup.YYYYMMDD`: daily per-board history, append-only (see ROLLUP_PREFIX).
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
/**
 * `rollup.YYYYMMDD`: append-only daily per-board rollup (gzip NDJSON, one RollupRow per board
 * fetched successfully). Never deleted by the generation cleanup, which only touches `jobs.` and
 * `domains.` keys. A second refresh on the same UTC day replaces that day's rollup.
 */
export const ROLLUP_PREFIX = 'rollup.';
/** `rollup-part.<version>.<nn>`: rollup rows of one shard, kept until the generation is published. */
export const ROLLUP_PART_PREFIX = 'rollup-part.';

export function rollupKey(day: Date): string {
  return `${ROLLUP_PREFIX}${day.toISOString().slice(0, 10).replace(/-/g, '')}`;
}

export function rollupPartKey(version: string, shard: number): string {
  return `${ROLLUP_PART_PREFIX}${version}.${String(shard).padStart(2, '0')}`;
}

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

/**
 * The index exists but this build cannot use it (unknown layout major, malformed manifest, or
 * the store could not be read). Readers turn it into a non-charging "index unavailable" outcome.
 */
export class IndexUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexUnavailableError';
  }
}

/**
 * Live manifest, or null when no index has been published yet. Throws IndexUnavailableError
 * when a manifest exists but its layout major is not SUPPORTED_SCHEMA_MAJOR or it is malformed,
 * so a format change never silently looks like "no index".
 */
export async function readManifest(store: IndexStore): Promise<IndexManifest | null> {
  const raw = await store.getJson<unknown>(KEYS.manifest);
  if (raw === null) return null;
  const schemaVersion = manifestSchemaVersion(raw);
  if (schemaVersion === null) {
    throw new IndexUnavailableError('the index MANIFEST carries no schema version');
  }
  if (Number(schemaVersion.split('.')[0]) !== SUPPORTED_SCHEMA_MAJOR) {
    throw new IndexUnavailableError(
      `the index MANIFEST has schemaVersion ${schemaVersion}, this build reads ${SUPPORTED_SCHEMA_MAJOR}.x only`,
    );
  }
  const parsed = IndexManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new IndexUnavailableError(
      `the index MANIFEST (schemaVersion ${schemaVersion}) is malformed${issue ? ` at "${issue.path.join('.')}"` : ''}`,
    );
  }
  return parsed.data;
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
