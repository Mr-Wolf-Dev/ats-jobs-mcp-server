# AGENTS.md

Repository rules and engineering workflow for **ATS Jobs API: Greenhouse, Lever, Ashby, Workable ($4/1K jobs) (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Recruitee, Personio, Teamtailor + MCP)**.

## Architecture & Boundaries

- **TypeScript strict mode** (`strict: true`, `noUncheckedIndexedAccess: true`, ESM `NodeNext`).
- **HTTP-only**: Never introduce Playwright, Puppeteer, or headless browser dependencies. Target `< 512 MB` RAM.
- **Pure `src/domain/`**: `src/domain/**` MUST NOT import `apify`, `crawlee`, `got-scraping`, `@modelcontextprotocol/sdk`, or `../shared/*` (enforced by `eslint.config.js`).
- **Ports & Adapters**:
  - `src/domain/`: Zod schemas, pure parsers, filters, normalization.
  - `src/ports/`: Interfaces / pre-agreed test seams (`DataSource`).
  - `src/shared/`: Reusable runtime kit (`billing-meter.ts`, `http-client.ts`, `mcp-http-server.ts`, `actor-runner.ts`).
  - `src/adapters/`: Platform wiring (`apify-actor.ts`, `mcp-server.ts`, HTTP sources).
  - `src/main.ts`: Thin entrypoint.

## Verification Commands

Always run before pushing:

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

## Job index (v1)

- `mode`: `boards` (default, v0 behaviour), `search` (shared index), `refresh-index` (owner only, gated by the `INDEX_REFRESH_TOKEN` env secret matching input `refreshToken`; never billed).
- Store: named key-value store `ats-index` (env `ATS_INDEX_STORE` = store ID or `username~ats-index` on Apify; user runs read it via the API and never create a store). Layout in `src/adapters/index-layout.ts`: `SLUG_INDEX`, `jobs.<version>.<nn>` gzipped NDJSON shards (64, no descriptions), `domains.<version>`, `MANIFEST` written last, `MANIFEST_PREVIOUS` for rollback, `BOARD_HEALTH` (3 consecutive 404 = skipped).
- Discovery: Common Crawl CDX (`src/adapters/cdx-client.ts`), sequential with backoff; `CC-MAIN-YYYY-WW:lever` restricts an older crawl to some providers (Lever blocks CCBot in recent crawls).
- Rollback: copy `MANIFEST_PREVIOUS` over `MANIFEST`.
- Refresh politeness: global 20 / 6 per ATS in flight, Personio and Workable capped at 2 and 1 board/s; 3 consecutive HTTP 429 suspend a provider for the run. Boards that fail transiently (429, 5xx, timeout) keep their previous records up to 72 h (`fetchedAt` per record, `carriedBoards` in the manifest). Shard order rotates per run.
- Migrations: Apify migrated the 1 h refresh 3 times in 20 min on 2026-11-30. `REFRESH_STATE` is checkpointed after every shard (per-shard accounting, merged only when the shard is written); a restarted run resumes the same generation if the checkpoint is < 6 h old.
- `refreshSampleSize` / `refreshProviders` make a trial run: report in `MANIFEST_TRIAL`, shards deleted, live index untouched.
- On Apify the Actor runs with LIMITED_PERMISSIONS: it can only use a named store it created itself (run `refresh-index` once to create `ats-index`; a store created from the CLI/Console is not writable by the Actor).
