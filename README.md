# ATS Jobs API: Greenhouse, Lever, Ashby, Workable ($4/1K jobs)

> Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Recruitee, Personio & Teamtailor job boards in one normalized schema, by board slug or just the company domain, plus a Standby MCP server.

[![Mr-Wolf-Dev/ats-jobs-mcp-server MCP server](https://glama.ai/mcp/servers/Mr-Wolf-Dev/ats-jobs-mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/Mr-Wolf-Dev/ats-jobs-mcp-server)

Extract, filter, and normalize **live tech & startup job postings**, **salary ranges**, **remote roles**, and **B2B hiring intent signals** directly from **Greenhouse**, **Lever**, **Ashby**, **SmartRecruiters**, **Workable**, **Recruitee**, **Personio**, and **Teamtailor** — available both as an **HTTP-only Apify Actor** and as a **Standby MCP Server** for AI agents.

Designed for **Pay-Per-Event (PPE)** cost efficiency with **zero headless browsers** and **no proxies required** (runs smoothly on **256 MB RAM**).

---

## Why Use This Multi-ATS Scraper & MCP Server?

- **8 ATS Platforms, 1 Unified Schema:** Query **Greenhouse**, **Lever**, **Ashby**, **SmartRecruiters**, **Workable**, **Recruitee**, **Personio**, and **Teamtailor** public job feeds in a single run — US startups and European scale-ups alike.
- **Search all boards (`mode: "search"`):** Query one shared index of every board we know (built from Common Crawl, refreshed on a schedule) by keyword, company, location, ATS, workplace type and date, without knowing a single slug. Every item says how fresh the index is (`indexUpdatedAt`).
- **No slugs needed (`companyDomains`):** Pass `bunq.com` or `oatly.com`; the Actor finds the company's public ATS board (first from the index's verified domain map, then by guessing the slug), tells you which one it matched (`resolvedBoard`), and never charges for companies it cannot match.
- **Zero Headless Browsers:** Pure HTTP/JSON/XML (`got-scraping`) — sub-second board fetches, 256 MB RAM, maximum PPE margin.
- **Automatic Salary & Seniority Extraction:** Reads structured compensation (Ashby `summaryComponents`) and parses salary ranges from job text (Lever/Greenhouse), plus infers `seniority` (`intern` → `executive`) and `workplaceType` (`remote` / `hybrid` / `onsite`).
- **B2B Hiring Intent Signals (`detect_hiring_signals`):** Spot which target accounts are scaling Engineering, AI, or Sales teams in real time.
- **Fault-Isolated Batching:** A 404 or typo on one board never aborts the remaining company boards.
- **Dual Mode (Batch + Standby MCP):** Export JSON/CSV datasets for **n8n** and **Make**, or connect **Claude Desktop** and **Cursor** directly via Streamable HTTP MCP.

---

## Supported Board Formats (`boards`)

Pass either `provider:slug` or the full public ATS board URL:

| ATS | `provider:slug` Example | Supported URL Example |
| --- | --- | --- |
| Greenhouse | `greenhouse:stripe` | `https://boards.greenhouse.io/stripe` |
| Lever | `lever:spotify` | `https://jobs.lever.co/spotify` |
| Ashby | `ashby:openai` | `https://jobs.ashbyhq.com/openai` |
| SmartRecruiters | `smartrecruiters:BoschGroup` | `https://jobs.smartrecruiters.com/BoschGroup` |
| Workable | `workable:huggingface` | `https://apply.workable.com/huggingface/` |
| Recruitee | `recruitee:bunq` | `https://bunq.recruitee.com/` |
| Personio | `personio:1komma5grad` | `https://1komma5grad.jobs.personio.de/` |
| Teamtailor | `teamtailor:oatly` | `https://oatly.teamtailor.com/jobs` |

### Fields available per ATS

What each public feed actually publishes (other fields are `null`):

| Field | Greenhouse | Lever | Ashby | SmartRecruiters | Workable | Recruitee | Personio | Teamtailor |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `department` | yes | yes | yes | yes | yes | yes | yes | yes |
| `workplaceType` / `isRemote` | from location | yes | yes | yes | remote flag only | remote / hybrid / onsite | from location text | remote / hybrid / onsite |
| `employmentType` | – | yes | yes | yes | yes | yes | yes (+ schedule) | – |
| Salary | from text* | from text | structured | – | from text* | structured, else text | structured | from text* |
| `salaryPeriod` | – | – | – | – | – | yes | yes | – |
| `postedAt` | yes | yes | yes | yes | yes | yes | yes | yes |
| `description` | yes* | yes | yes | – | yes* | yes | yes | yes |
| `applyUrl` | yes | yes | yes | yes | yes | yes | job page + `#apply` | job page |

\* only with `includeDescription: true`.

---

## Search All Boards (`mode: "search"`)

Don't know any company yet? Switch **Mode** to **Search** and query the shared index instead of individual boards:

```json
{
  "mode": "search",
  "keywords": ["rust", "platform engineer"],
  "locations": ["Germany", "Remote"],
  "workplaceTypes": ["remote", "hybrid"],
  "postedWithinDays": 14,
  "maxItems": 100
}
```

- **What is in the index:** every public board on the 8 supported ATS that we found in Common Crawl (plus a few seeds), re-fetched on a schedule and stored as compact job records **without descriptions**. Coverage measured on 2026-11-30: **16,285 boards** discovered (Greenhouse 4,291 · Workable 3,675 · Lever 2,429 · Personio 2,415 · Ashby 1,100 · SmartRecruiters 903 · Recruitee 829 · Teamtailor 643), of which about **9,300 answered with open jobs** in one refresh, for roughly **400,000 open jobs** (Greenhouse ~143k, SmartRecruiters ~128k, Lever ~38k, Ashby ~32k, Workable ~18k, Personio ~17k, Recruitee ~15k, Teamtailor ~8k). The rest are boards that no longer exist (404), have no open jobs, disabled feeds or robots.txt rules.
- **Filters:** `keywords` (title, department, company name: title hits rank first), `companies`, `locations` (substring, e.g. a city or country), `departments`, `providers`, `workplaceTypes`, `remoteOnly`, `postedWithinDays` / `postedAfter`, `maxItems` (up to 2,000). Results are ranked by keyword relevance, then newest first.
- **Freshness is explicit:** every item carries `indexUpdatedAt` (when its board was last fetched), and the run's `SUMMARY` record reports `indexVersion`, `indexAgeHours` and `stale`. If the index is older than **72 hours** the log and the summary say so; if it does not exist yet, the run says so and returns nothing. Jobs can close between two refreshes: use `boards` mode when you need live data for specific companies.
- **Descriptions on demand:** with `includeDescription: true` the Actor re-fetches live only the boards of the jobs it returns. A job that has closed since the last refresh comes back with `description: null`.
- **Billing:** the same `job-extracted` event per returned job. Empty results, a missing index and filtered-out jobs are never charged.

The index refresh itself (`mode: "refresh-index"`) runs on the owner's schedule and account: it is rejected without the owner's secret token, so a user run can never trigger (or pay for) a crawl.

---

## Company Domains (`companyDomains`): No Slugs Needed

Don't know whether a company uses Workable or Recruitee, or what its board is called? Pass the website:

```json
{
  "companyDomains": ["huggingface.co", "bunq.com", "oatly.com"],
  "keywords": ["Engineer"],
  "maxItems": 100
}
```

For each domain the Actor:

1. looks the domain up in the index's **domain map** (learned from job URLs hosted on the company's own site during the last refresh): when it is there, that board is fetched directly, with no namesake risk (`matchedBy: "index"`, `domainMatch: true`);
2. otherwise takes the company name from the domain (`careers.bunq.com` → `bunq`, `monzo.co.uk` → `monzo`, plus a variant without hyphens) and tries **Greenhouse → Lever → Ashby → Workable → Recruitee → Personio → Teamtailor → SmartRecruiters** in that fixed order and keeps the **first board with open jobs** (if no board has open jobs, the first existing empty board is reported; `matchedBy: "slug-guess"`);
3. adds `companyDomain` and `resolvedBoard` (e.g. `recruitee:bunq`) to every job it returns, pushes and charges that company's jobs right away, and moves on.

The run log and the `SUMMARY` record of the default key-value store list every company as **resolved** (board, jobs delivered, and `domainMatch`: `true` when the job URLs are hosted on the company's own domain) or **unresolved** (with the reason), plus the companies **skipped** because `maxItems` was already reached. Unresolved and skipped companies, failed requests and filtered-out jobs are **never charged**. Results are cached within a run, at most 3 companies are probed in parallel, every request has a 15 s timeout, and `Retry-After` is honoured.

You can mix `boards` and `companyDomains`; `maxItems` and de-duplication apply across both.

---

## Input Examples (Copy-Paste)

### 1. Remote AI & Engineering Roles Across Top Tech Companies
```json
{
  "boards": ["greenhouse:stripe", "lever:spotify", "ashby:openai"],
  "keywords": ["AI", "Infrastructure", "Engineer"],
  "remoteOnly": true,
  "maxItems": 50
}
```

### 2. B2B Sales Hiring Signals (Lead Generation Trigger)
```json
{
  "boards": ["greenhouse:stripe", "ashby:openai", "smartrecruiters:BoschGroup"],
  "keywords": ["Account Executive", "Head of Sales", "Solutions"],
  "postedAfter": "2026-11-01",
  "maxItems": 100
}
```

### 3. Search Every Indexed Board (no slugs)
```json
{
  "mode": "search",
  "keywords": ["Account Executive"],
  "locations": ["London", "United Kingdom"],
  "postedWithinDays": 7,
  "maxItems": 200
}
```

### 4. Auto-Detect the ATS from Company Websites
```json
{
  "companyDomains": ["huggingface.co", "bunq.com", "oatly.com", "channable.com"],
  "remoteOnly": false,
  "postedAfter": "2026-11-01",
  "maxItems": 200
}
```

---

## Standby MCP Server for AI Agents

Connect **Cursor**, **Claude Desktop**, or any Streamable HTTP MCP client to:

```text
https://mr-wolf-1--ats-jobs-mcp-server.apify.actor/mcp
```

### Exposed MCP Tools
- `search_ats_jobs(boards, companyDomains, keywords, locations, departments, remoteOnly, postedAfter, includeDescription, maxItems)` — pass `boards`, `companyDomains` (up to 25), or both; the response adds `resolvedCompanies` and `unresolvedCompanies`.
- `get_company_jobs(board, remoteOnly, includeDescription, maxItems)`
- `detect_hiring_signals(boards, companyDomains, keywords, postedAfter)`
- `search_jobs_index(keywords, companies, locations, departments, providers, workplaceTypes, remoteOnly, postedWithinDays, includeDescription, limit)` — searches the shared index of all known boards; `limit` 1-25 (default 10), no descriptions unless asked; the response includes the index version, age and `stale` flag. Charged one `mcp-query`; nothing when the index is missing.

See [`docs/integrations/mcp-clients.md`](./docs/integrations/mcp-clients.md) for client configuration snippets.

---

## Automation Integrations (n8n & Make)

- **n8n workflow template:** [`docs/integrations/n8n-workflow.json`](./docs/integrations/n8n-workflow.json)
- **Make.com scenario blueprint:** [`docs/integrations/make-scenario.json`](./docs/integrations/make-scenario.json)

---

## Output

One dataset item per job posting (deduplicated by `jobId`, newest first). Example item (description truncated):

```json
{
  "jobId": "greenhouse:datadog:8414434",
  "provider": "greenhouse",
  "companySlug": "datadog",
  "companyName": "Datadog",
  "title": "Enterprise Sales Engineer - Germany",
  "department": "Enterprise Sales Engineering",
  "location": "Germany, Remote",
  "workplaceType": "remote",
  "isRemote": true,
  "employmentType": null,
  "seniority": "unknown",
  "salaryMin": null,
  "salaryMax": null,
  "salaryCurrency": null,
  "postedAt": "2026-11-26",
  "jobUrl": "https://careers.datadoghq.com/detail/8414434/?gh_jid=8414434",
  "applyUrl": "https://careers.datadoghq.com/detail/8414434/?gh_jid=8414434",
  "description": "As an Enterprise Sales Engineer, you will provide technical expertise..."
}
```

| Field | Type | Description |
| --- | --- | --- |
| `jobId` | string | Unique canonical ID `provider:slug:id`. |
| `provider` | string | `greenhouse`, `lever`, `ashby`, `smartrecruiters`, `workable`, `recruitee`, `personio` or `teamtailor`. |
| `companySlug` | string | ATS board slug as passed in `boards`. |
| `companyName` | string | Company display name (from the ATS, or derived from the slug). |
| `title` | string | Job title. |
| `department` | string \| null | Department or team. |
| `location` | string | Location as published (`Unspecified` if missing). |
| `workplaceType` | string | `remote`, `hybrid`, `onsite` or `unknown`. |
| `isRemote` | boolean | `true` when the role is marked or detected as remote. |
| `employmentType` | string \| null | Employment type as published (always `null` for Greenhouse and Teamtailor). |
| `seniority` | string | Inferred from the title: `intern`, `junior`, `mid`, `senior`, `staff`, `lead`, `executive` or `unknown`. |
| `salaryMin` | number \| null | Minimum salary (annual unless `salaryPeriod` says otherwise). |
| `salaryMax` | number \| null | Maximum salary (annual unless `salaryPeriod` says otherwise). |
| `salaryCurrency` | string \| null | ISO 4217 currency code. |
| `salaryPeriod` | string \| null | `yearly`, `monthly`, `weekly`, `daily` or `hourly` when the ATS states it (Recruitee, Personio); absent or `null` otherwise. |
| `postedAt` | string \| null | Publication date (`YYYY-MM-DD`). |
| `jobUrl` | string | Public job posting URL. |
| `applyUrl` | string \| null | Direct application URL. |
| `description` | string \| null | Plain-text description, only when `includeDescription` is `true`. |
| `companyDomain` | string | Only on jobs found via `companyDomains`: the domain you passed (normalized). |
| `resolvedBoard` | string | Only on jobs found via `companyDomains`: the board it matched, `provider:slug`. |

The **Jobs Overview** table view in the Console shows the main columns; the full items are available as JSON, CSV or Excel via the dataset API.

---

## Pricing

Pay-Per-Event (PPE): you pay only for what the Actor delivers. Prices in USD, as currently set in the Apify Console:

| Event | When it is charged | Free plan | Bronze | Silver | Gold / Platinum / Diamond |
| --- | --- | --- | --- | --- | --- |
| `job-extracted` | Once per normalized job pushed to the dataset (batch mode, `boards` and `search`) | $0.004 | $0.0036 | $0.0032 | $0.0028 |
| `mcp-query` | Once per MCP tool call in Standby mode | $0.005 | $0.0045 | $0.004 | $0.0035 |
| `apify-actor-start` | Once per run, per GB of memory (minimum 1) | $0.00005 | $0.00005 | $0.00005 | $0.00005 |

Higher Apify subscription tiers get the Store discounts shown above automatically. Example: a batch run returning 100 jobs on the free plan costs about 100 x $0.004 + $0.00005 = **$0.40**. Boards that fail, companies from `companyDomains` that cannot be matched, and jobs removed by your filters are never charged.

---

## Limitations

- **The search index covers only boards Common Crawl has seen.** The directory comes from Common Crawl, so a board appears only if Common Crawl crawled one of its pages; Lever blocks Common Crawl's crawler in recent crawls, so Lever boards come from a mid-2025 crawl and some no longer exist. Workable limits how many boards one IP can read per hour: per refresh only part of the ~3,700 Workable boards is re-read, and boards not re-read keep their previous jobs for at most 72 hours (their `indexUpdatedAt` shows when they were really fetched). Companies whose board was never crawled are not in `search` results (use `boards` or `companyDomains` for them). Board slugs from older crawls that now return 404 drop out after three consecutive refreshes.
- **Search results are as fresh as the last refresh** (target: twice a day). Every item carries `indexUpdatedAt`; past 72 hours the run flags the index as stale. Search keywords match title, department and company name only (the index stores no descriptions).
- **`companyDomains` uses the index domain map first, then guesses the slug from the domain name.** The domain map knows a company only when its job URLs point to its own site (Greenhouse custom career pages, Recruitee and Teamtailor career domains); for the rest the Actor guesses. It misses companies whose board slug differs from the domain (`acme-inc` on `acme.io`), boards that live only on a custom career domain, and ATS outside the list. A guess can also match a **namesake**: the first board in the fixed order with that slug wins (e.g. `lunar.app` matches an Ashby board called `lunar`, while Lunar the bank uses Teamtailor). Check `domainMatch` in the `SUMMARY` record; when it is `false`, pass the exact board in `boards` instead.
- **Not supported: Workday, Taleo, iCIMS, LinkedIn, Indeed.** Workday career sites answer Apify datacenter IPs with a Cloudflare challenge (HTTP 429) and Workday's site terms forbid scrapers, and tenant/site names cannot be derived from a domain.
- **robots.txt is honoured per tenant** for Workable, Recruitee, Personio and Teamtailor: a career site that disallows its feed (for example `polestar.teamtailor.com`) is skipped and reported, not fetched.
- **Personio only works when the company has enabled its XML feed**, and only on `<slug>.jobs.personio.de`. Without `includeDescription` the smaller English feed is read; with it, the company's default-language feed (descriptions often in German).
- **Workable remote status is a single flag** (no hybrid), and Personio remote status is read from the office name (e.g. `Berlin (Remote)`).
- **Keyword matching on descriptions needs `includeDescription: true`.** Without it, `keywords` are matched against `title` and `department` only.
- **Salaries are partial.** Structured compensation is used when Ashby, Recruitee or Personio publish it (Recruitee and Personio also give `salaryPeriod`, often `monthly`); for Greenhouse, Lever, Workable and Teamtailor the range is parsed from the description text (Greenhouse and Workable text is fetched only when `includeDescription` is `true`). SmartRecruiters postings never carry salary or description in this Actor.
- **`seniority` and `workplaceType` are inferred** from the title, location and ATS flags, so `unknown` is common.
- **`postedAfter` drops jobs without a publication date.** Greenhouse dates use `first_published`, falling back to `updated_at`.
- **`maxItems` (max 2,000) is applied after filtering**, across `boards` and `companyDomains`. Greenhouse, Lever, Ashby, Workable, Recruitee and Personio return the whole board in one request; SmartRecruiters and Teamtailor are paginated up to `maxItems`.
- **Ordering.** Jobs from `boards` arrive newest first; jobs from `companyDomains` are pushed company by company in input order (newest first within each company), so `maxItems` is filled by the first companies in your list.
- **A failed board (typo, 404, private board) is skipped** with a warning in the log; the other boards are still processed.

---

## Local Development

```bash
npm run typecheck && npm run lint && npm test && npm run build
apify run --purge
```

---

## Frequently Asked Questions (FAQ)

**Does this ATS Jobs Scraper require proxies or a headless browser?**
No. It reads the public job feeds of **Greenhouse**, **Lever**, **Ashby**, **SmartRecruiters**, **Workable**, **Recruitee**, **Personio** (XML) and **Teamtailor** (RSS) directly over HTTP (`256 MB` RAM), keeping execution times fast and Pay-Per-Event (PPE) margins high.

**How do I extract B2B hiring intent signals for lead generation?**
Pass your target accounts in `boards` (e.g. `["greenhouse:stripe", "ashby:openai"]`) or just their websites in `companyDomains` (e.g. `["bunq.com", "oatly.com"]`), filter by `keywords` such as `["Head of Sales", "Account Executive", "DevOps"]` and `postedAfter`, or call the `detect_hiring_signals` MCP tool from Claude Desktop or Cursor.

**Does it extract salaries and remote status automatically?**
Yes. It reads structured compensation from Ashby (`summaryComponents`), Recruitee and Personio, parses salary ranges from Lever and Greenhouse job descriptions, normalizes `workplaceType` (`remote`, `hybrid`, `onsite`), and infers `seniority` (`intern` to `executive`).

**Can I use this with n8n, Make, or AI Agents (MCP)?**
Yes. Use batch mode via the Apify API / n8n / Make blueprints, or connect any Streamable HTTP MCP client to `https://mr-wolf-1--ats-jobs-mcp-server.apify.actor/mcp`.


---

## Related Actors by mr.wolf

- **[Email Provider Detector (Google Workspace vs Microsoft 365) + MCP](https://apify.com/mr.wolf/domain-intel-mcp-server)** — Enrich hiring companies with tech stack, DNS/MX/SPF/DMARC email readiness, and contact pages.
- **[EU TED Tenders Scraper & Alerts + MCP](https://apify.com/mr.wolf/eu-tenders-mcp-server)** — Extract and filter active European public procurement notices.
- **[SAM.gov US Federal Contract Opportunities + MCP](https://apify.com/mr.wolf/us-sam-tenders-mcp-server)** — Keyless US federal contract opportunities, NAICS codes, and contracting officer contacts.

---

## Quick REST API Call

```bash
curl -X POST "https://api.apify.com/v2/acts/mr.wolf~ats-jobs-mcp-server/run-sync-get-dataset-items?token=YOUR_APIFY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"boards": ["greenhouse:stripe"], "companyDomains": ["bunq.com"], "maxItems": 20}'
```

## Related HTTP-Only MCP Actors by mr.wolf

All Actors run HTTP-only (< 512 MB RAM, zero headless browsers) with Pay-Per-Event pricing and Streamable HTTP Standby MCP endpoints:

| Actor | Use Case | Apify Store | Source |
| --- | --- | --- | --- |
| **Shopify Store Intel, Apps & Catalog** | Themes, 28+ apps & pixels, BNPL payments, /products.json | [Apify Store](https://apify.com/mr.wolf/shopify-store-intel-mcp-server) | [GitHub](https://github.com/Mr-Wolf-Dev/shopify-store-intel-mcp-server) |
| **EU VAT Validator (VIES) & GLEIF LEI Lookup** | GLEIF LEI parent trees, EU VIES VAT, French SIRENE | [Apify Store](https://apify.com/mr.wolf/global-kyb-entity-mcp-server) | [GitHub](https://github.com/Mr-Wolf-Dev/global-kyb-entity-mcp-server) |
| **FDA Recalls, 510(k) & Clinical Trials** | openFDA recalls, 510(k) clearances, ClinicalTrials.gov v2 | [Apify Store](https://apify.com/mr.wolf/pharma-regulatory-mcp-server) | [GitHub](https://github.com/Mr-Wolf-Dev/pharma-regulatory-mcp-server) |
| **SEC EDGAR Filings & XBRL Financials** | 10-K, 10-Q, 8-K, Form 4 & US-GAAP XBRL metrics | [Apify Store](https://apify.com/mr.wolf/sec-edgar-mcp-server) | [GitHub](https://github.com/Mr-Wolf-Dev/sec-edgar-mcp-server) |
| **B2B Domain Intel & Email Verifier** | DNS/MX/SPF/DMARC deliverability, tech stack & contacts | [Apify Store](https://apify.com/mr.wolf/domain-intel-mcp-server) | [GitHub](https://github.com/Mr-Wolf-Dev/domain-intel-mcp-server) |
| **EU Public Tenders & Grants (TED Europa)** | European procurement notices by CPV, country & budget | [Apify Store](https://apify.com/mr.wolf/eu-tenders-mcp-server) | [GitHub](https://github.com/Mr-Wolf-Dev/eu-tenders-mcp-server) |
| **SAM.gov US Federal Contracts** | Keyless US federal RFPs, NAICS & contracting officers | [Apify Store](https://apify.com/mr.wolf/us-sam-tenders-mcp-server) | [GitHub](https://github.com/Mr-Wolf-Dev/us-sam-tenders-mcp-server) |
