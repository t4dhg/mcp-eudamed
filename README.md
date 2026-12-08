[![European Commission — EUDAMED](https://raw.githubusercontent.com/t4dhg/mcp-eudamed/main/docs/assets/eudamed-header.svg)](https://ec.europa.eu/tools/eudamed/)

**Independent, unofficial integration.**

# EUDAMED MCP

**Search European medical-device records from your AI assistant.**

[![npm version](https://img.shields.io/npm/v/%40t4dhg%2Fmcp-eudamed)](https://www.npmjs.com/package/@t4dhg/mcp-eudamed)
[![npm downloads](https://img.shields.io/npm/dm/%40t4dhg%2Fmcp-eudamed)](https://www.npmjs.com/package/@t4dhg/mcp-eudamed)
[![Official MCP Registry](https://img.shields.io/badge/MCP_Registry-listed-2d6a4f)](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.t4dhg%2Fmcp-eudamed/versions/latest)
[![t4dhg/mcp-eudamed MCP server](https://glama.ai/mcp/servers/t4dhg/mcp-eudamed/badges/score.svg)](https://glama.ai/mcp/servers/t4dhg/mcp-eudamed)
[![Audited by AddonAudit](https://addonaudit.com/badges/io-github-t4dhg-mcp-eudamed.svg)](https://addonaudit.com/addon/io-github-t4dhg-mcp-eudamed/)
[![Listed on MCPServers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/t4dhg/mcp-eudamed)
[![TypeScript types included](https://img.shields.io/badge/types-included-3178c6.svg)](https://www.npmjs.com/package/@t4dhg/mcp-eudamed?activeTab=code)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/t4dhg/mcp-eudamed)](https://github.com/t4dhg/mcp-eudamed/stargazers)
[![CI](https://github.com/t4dhg/mcp-eudamed/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/t4dhg/mcp-eudamed/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/t4dhg/mcp-eudamed/branch/main/graph/badge.svg)](https://codecov.io/gh/t4dhg/mcp-eudamed)
[![Node.js 22.16+](https://img.shields.io/badge/Node.js-22.16%2B-brightgreen.svg)](https://nodejs.org/)
[![MCP Compatible](https://img.shields.io/badge/MCP-Compatible-green.svg)](https://modelcontextprotocol.io/)

**Independent, unofficial integration · Never writes to EUDAMED · No API key required**

A Model Context Protocol server for the European Commission's public EUDAMED data. Search every public device record on your own computer, by identifier, partial name, EMDN code or keyword, verify economic operators, decode classification and status values, and investigate a device without losing the distinction between a public record and verified conformity evidence. It never writes to EUDAMED.

Start with a company name, device name or UDI. Find candidate records, identify the registered manufacturer and build an evidence checklist with source links and explicit gaps.

**7 tools · 3 guided workflows · 5 readable resources**

[Get started](#install-and-connect) · [How device data works](#how-device-data-works) · [Example requests](#try-these-requests) · [How evidence works](#understand-the-evidence) · [Official EUDAMED portal](https://ec.europa.eu/tools/eudamed/)

## What makes it useful

- **Search the whole registry, not one record at a time.** Match part of a trade, device or manufacturer name, an EMDN branch, or keywords such as "skin" across every public device, with an exact total and the manufacturers behind the matches.
- **Identity before interpretation.** Preserve leading zeroes in UDIs, match identifiers whole, and keep multiple candidates visible.
- **Find the actual manufacturer.** A supplied SRN can belong to another company in the same group. Investigation searches device identity independently and follows the manufacturer SRN in the returned record.
- **Evidence you can trace.** Device results name the daily file they came from, its publication date and the local query that ran. Actor and reference results carry the exact request URL, original retrieval time, API version and cache status.
- **Honest gaps.** Missing flags remain unknown. Failed requests remain failures. IFUs, declarations and certificates remain unverified until obtained separately.
- **Small tool surface.** Seven tools cover device search, operator verification, reference decoding, data status, a bounded investigation workflow and deleting the local data. Prompts are also resources, so clients can read the procedures without invoking a slash command.
- **Conservative by default.** Serialized requests, bounded retries, timeouts, response-size limits, short-lived caching, organizational-only actor data, and a downloaded file that is validated before it replaces the previous one.

This is an independent integration, not an official European Commission product. Public registration does not independently establish product conformity. The server does not retrieve IFUs or certificates and does not issue a compliant/non-compliant verdict.

## Install and connect

Requires Node.js 22.16 or later (Node 22.16+ or 24+; earlier builds lack the SQLite full-text search this needs) and about 9 GB of free disk space for the device data, or about 15 GB while a daily update keeps the previous snapshot searchable (see [How device data works](#how-device-data-works)). Add this entry to your MCP client's server configuration:

```json
{
  "mcpServers": {
    "eudamed": {
      "command": "npx",
      "args": ["-y", "@t4dhg/mcp-eudamed"]
    }
  }
}
```

To build from source, run `npm ci && npm run build` in the checkout and configure `node` with the absolute path to `dist/cli.js`.

The server uses stdio. Standard output is reserved for MCP messages. No credentials or `.env` file are needed. Optional configuration is read from the process environment; `.env` files are not loaded automatically.

For reproducible installs, append `@<version>` to the package name using a release from [npm](https://www.npmjs.com/package/@t4dhg/mcp-eudamed?activeTab=versions).

For programmatic use, import `EudamedClient`, `investigate` or `createServer` from the package. Importing the library does not start a transport. Device searches throw `DatasetNotReadyError` until the local device data exists, so prepare it first:

```typescript
import { EudamedClient, investigate } from '@t4dhg/mcp-eudamed';

const api = new EudamedClient();
await api.dataset.sync(); // downloads and indexes the daily file the first time

const results = await api.devices({
  primaryDi: 'YOUR_PRIMARY_UDI_DI',
});
const skin = await api.devices({ keywords: 'skin', limit: 10 });

const dossier = await investigate(api, {
  manufacturerSrn: 'US-MF-000000001',
  tradeName: 'YOUR_DEVICE_NAME',
});
```

## How device data works

EUDAMED no longer answers per-device queries through its public API. Since December 2026 it publishes every public device record as one gzip file, about 1.8 GB compressed and about 8.1 million records, regenerated each morning and available from 07:00 Brussels time. This server therefore searches devices on your computer:

1. The first device search after each day's publication checks whether EUDAMED has published a new file. The check is a one-byte ranged request; nothing is downloaded if the file has not changed.
2. If there is a new file, the server downloads it in the background, indexes it into a local SQLite database and validates it. Until the first download has finished, `eudamed_devices` and `eudamed_investigate` answer with `status: "preparing-dataset"`, progress and a retry time instead of results. If your MCP client asks for progress (sends a progress token), the tool instead waits for up to `EUDAMED_PROGRESS_WAIT_MS` (default 25 seconds), sending MCP progress notifications with one overall percentage across downloading and indexing, and answers with results if the data is ready by then. The default keeps the whole request inside the 60-second request timeout common to MCP clients. Raise it only if your client resets its timeout when progress arrives (in the MCP TypeScript SDK, `resetTimeoutOnProgress`). If preparation fails, or automatic download is off, device tools answer with `status: "dataset-unavailable"` and a message saying what to do. Once a snapshot exists, searches use it immediately, and results say when a newer file is being prepared.
3. The new snapshot replaces the previous one only after it is complete and validated, so searches keep working during the update. If the disk cannot hold both, the previous snapshot is deleted before the download starts, and the update says so. An interrupted download resumes where it stopped, including in a later session.

Measured on 8 December 2026 with that day's file (1.83 GB, 8,123,459 records) on an Apple M2 Max: the download took about 6 minutes on the connection used, indexing about 7 minutes, and the finished index is 7.2 GB. Disk use peaks at about 9.7 GB while the download and the new index exist side by side, plus the previous snapshot during a daily update, and memory use stays around 0.5 GB. Download time depends on your connection. On that snapshot, identifier and whole-name lookups answer in milliseconds, and keyword searches, partial-name searches and category filters within about 3 seconds, including ones matching hundreds of thousands of devices. A search can take longer the first time, while the operating system reads the index from disk.

The data lives in the operating system's cache folder: `~/Library/Caches/mcp-eudamed` on macOS, `$XDG_CACHE_HOME/mcp-eudamed` (or `~/.cache/mcp-eudamed`) on Linux and `%LOCALAPPDATA%\mcp-eudamed` on Windows. Set `EUDAMED_DATA_DIR` to use another disk; it must name a new or empty folder, because the server marks the folder as its own and will not write to or delete from a folder that holds other files. Every device result includes `localData` with the folder and its size. When you have finished, your assistant asks whether to delete the data with `eudamed_delete_local_data`; it is downloaded again automatically the next time you search devices.

To prepare the data in advance, or on a machine that sets `EUDAMED_AUTO_SYNC=false`, run the update in a terminal. It prints progress, and Ctrl+C stops it without losing the partial download:

```bash
npx -y @t4dhg/mcp-eudamed sync
```

Several sessions can share one data folder. A lock ensures that only one of them downloads at a time; the others report its progress.

## Try these requests

> Find the public EUDAMED record for this Primary UDI-DI. Show the legal manufacturer, authorised representative, risk class and the exact source query.

> I have a manufacturer SRN and a product name, but the manufacturer search is empty. Check whether the product is registered under a different legal entity.

> Find devices whose intended purpose mentions skin, and tell me which manufacturers make most of them.

> Build an evidence checklist for this device. Separate what EUDAMED says from what still needs a controlled IFU, declaration or certificate.

## Tools

| Tool                        | Purpose                                                                                      | Main inputs                                                                                                                                                                                                                                                                                    |
| --------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eudamed_devices`           | Search every public device on this computer; exact total, paging and facets                  | At least one of `primaryDi`, `basicUdi`, `manufacturerSrn`, `reference`, `tradeName`, `deviceName`, `manufacturerName`, `keywords`, `riskClass`, `applicableLegislationId`, `nomenclatureCode`, `specialDeviceTypeId`; optional `keywordFields`, `exact`, `limit`, `offset`, `language`, `raw` |
| `eudamed_actors`            | Verify one exact SRN with organizational fields only                                         | `actorId`                                                                                                                                                                                                                                                                                      |
| `eudamed_discover_actors`   | Discover exact legal/abbreviated company-name candidates, with portal fallback               | `name`, optional `country`, `role`, `limit`                                                                                                                                                                                                                                                    |
| `eudamed_references`        | Retrieve code translations, optionally narrowed locally                                      | `language`, `code`, `id`, `limit`                                                                                                                                                                                                                                                              |
| `eudamed_status`            | Report the published daily file, the local copy, any update in progress and an actor control | No arguments; never downloads or changes anything                                                                                                                                                                                                                                              |
| `eudamed_investigate`       | Resolve candidate devices and operators, decode fields and expose evidence gaps              | Device identity fields; `language`, `maxDevices`, `maxManufacturers`, `maxRepresentatives`, `deadlineMs`                                                                                                                                                                                       |
| `eudamed_delete_local_data` | Delete the device data this server keeps on this computer                                    | `confirm: true`, only after the user agrees                                                                                                                                                                                                                                                    |

No tool writes to EUDAMED. `eudamed_actors`, `eudamed_discover_actors`, `eudamed_references` and `eudamed_status` advertise read-only, non-destructive, idempotent, open-world annotations. `eudamed_devices` and `eudamed_investigate` are marked not read-only because they download and store the daily file on this computer. `eudamed_delete_local_data` is marked destructive and closed-world: it removes only files this server created. Tool errors return `isError: true`. Search tools provide JSON text and equivalent `structuredContent`. Investigation provides a concise report in text content and complete evidence in `structuredContent` (also including the report).

### Search a device

```json
{
  "primaryDi": "YOUR_PRIMARY_UDI_DI",
  "language": "en",
  "raw": true
}
```

Filters combine with AND:

- **Identifiers** (`primaryDi`, `basicUdi`, `reference`, `manufacturerSrn`) match the whole value, ignoring case and surrounding spaces.
- **Names** (`tradeName`, `deviceName`, `manufacturerName`) match anywhere in the name, ignoring case and accents: `lodz` finds `Łódź Médical`. Set `exact: true` to require the whole name.
- **`keywords`** requires every word to begin a word in the trade name, device name, model, reference, manufacturer name or intended purpose. `derm` finds "dermatology" and "dermatoscope"; `skin` finds "Skin lesion" but not "Maskintech". Results are ranked by relevance. `keywordFields` restricts the search to some of those fields.
- **`nomenclatureCode`** is an EMDN prefix: `Z1204` matches every code beneath it. `exact: true` requires the whole code.
- **`riskClass`** accepts a numeric ID or an exact English label such as `Class III`, resolved through reference data by CODE and ID. `applicableLegislationId` and `specialDeviceTypeId` take IDs from `eudamed_references`.

```json
{
  "keywords": "skin",
  "keywordFields": ["medicalPurpose"],
  "limit": 20
}
```

Intended purpose (`MEDICAL_PURPOSE`) is filled in for only about 2% of devices in the daily file (1.7% in a 76,122-record sample), so a search restricted to `medicalPurpose` misses most relevant devices. For a topic question, search the default fields first and check which field matched.

Every result reports the exact `total`, and `limit` (default 20, maximum 100) and `offset` page through the matches. When there are more matches than `limit`, `facets` list the most common manufacturers and risk classes across all of them, which answers "who makes these?" without paging through thousands of records. The device tool returns normalized identity, operators, decoded values, tri-state flags, intended-purpose status and unverified document checklists. Set `raw: true` to retain the stored device fields. The library's `devices()` method always returns validated raw device records.

### Investigate a manufacturer mismatch

```json
{
  "manufacturerSrn": "YOUR_SUPPLIED_SRN",
  "tradeName": "YOUR_DEVICE_NAME",
  "maxDevices": 10,
  "maxManufacturers": 3,
  "maxRepresentatives": 3
}
```

The workflow:

1. Query Primary DI first, then Basic UDI, then each supplied name/reference independently as whole values, ignoring case, accents and repeated spaces. A stale name cannot suppress an exact UDI result.
2. Look up the supplied actor and its returned device portfolio.
3. Use the strongest nonempty route as target candidates, record conflicts with other supplied fields, and preserve alternative route candidates. Read manufacturer SRNs from target candidates and inspect their actors and bounded portfolios.
4. Verify authorised representatives for the selected evidence records.
5. Decode reference values and list the controlled documents still unverified.
6. Return query provenance, the device snapshot date, failures and omitted counts.

`targetEvidence` contains only target candidates from the strongest nonempty identity route. `portfolioEvidence` contains other manufacturer records and must not be attributed to the target. `evidence` remains a compatibility alias for **target evidence only**. Manufacturer-only investigations have no target evidence.

`searches` retains each independent query. `conflicts` records supplied-versus-observed disagreements; `alternativeCandidates` retains other search-route matches. `identityStatus` distinguishes identifier matches, candidates, ambiguity, conflicts, not-found, unresolved and portfolio-only results. Multiple versions remain separate candidates; the server does not automatically choose the latest. Missing operator identities and unmatched actor lookups appear in `unresolved`.

`status: "completed"` means execution completed, not that identity, documents or conformity have been established. `partial`, `timed-out` and `cancelled` retain gathered evidence and its limits. The concise report lists target identity, decoded fields, evidence gaps, conflicts, failures, bounds and next documents needed. Detailed records remain available in structured output.

## Prompts and resources

Each prompt takes a required `query` string containing known identifiers, names or the investigation question. Prompts supply procedures; they do not fetch data themselves.

| Prompt                   | Workflow                                                                |
| ------------------------ | ----------------------------------------------------------------------- |
| `investigate_device`     | Device identity, actual manufacturer, representatives and evidence gaps |
| `manufacturer_portfolio` | Verify an operator and inspect its bounded returned portfolio           |
| `conformity_evidence`    | Prepare a document checklist while preserving unverified claims         |

Readable resources:

- `eudamed://guides/search`
- `eudamed://guides/evidence`
- `eudamed://prompts/investigate_device`
- `eudamed://prompts/manufacturer_portfolio`
- `eudamed://prompts/conformity_evidence`

### Data status and category searches

Use `eudamed_status` to see where device data stands. It never downloads or changes anything. It reports the published daily file (version, date and size), the copy on this computer (date, device count, size, folder and whether it can be searched), any download or indexing in progress, and an uncached actor control (`GB-MF-000017972`, last known good 2026-11-09). Its `status` is one of:

| Status                  | Meaning                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| `available`             | The local copy is the file EUDAMED currently publishes                                          |
| `update-available`      | A newer file is published; the local copy stays searchable until the next search replaces it    |
| `syncing`               | A download or indexing run is in progress, in this session or another one                       |
| `not-downloaded`        | No local copy yet; the first device search downloads it                                         |
| `local-data-unreadable` | The local copy cannot be searched; delete it with `eudamed_delete_local_data` to download again |
| `upstream-unavailable`  | The daily file could not be reached while the actor API answered                                |
| `inconclusive`          | Neither check could be confirmed; the cause may be on this side of the network                  |

A failed check is not an empty search. For a manual cross-check use https://ec.europa.eu/tools/eudamed/#/screen/search-device; the server does not call that portal's API.

Category filters (`riskClass`, `applicableLegislationId`, `nomenclatureCode`, `specialDeviceTypeId`) run against the local snapshot like any other filter. Use `eudamed_references` with the relevant CODE to obtain legislation and software-type IDs. Class and category matches are candidates for further investigation, not proof of certificate ownership.

Actor and reference requests still go to the live API. The client follows bounded upstream continuation links there; `provenance.truncated` is true for either an output cap or incomplete paging, and `locallyTruncated` identifies only the output cap. Results retain decoded labels alongside IDs, with CODE-specific joins and unresolved values preserved. Current certificate scope remains unverified.

## Understand the evidence

| Output                                      | Meaning                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sourceUrl`, `retrievedAt`, `apiVersion`    | Device results: the daily file and when it was downloaded. Actor and reference results: the request URL and original retrieval time, kept on cache hits |
| `provenance.snapshot`, `localQuery`         | Device results: the file's version (ETag), publication date and record count, and the local query that ran                                              |
| `coverage`                                  | `public-extract-snapshot` for device results; `unknown` for actor and reference results                                                                 |
| `total`, `offset`, `facets`                 | Device results: every match in the snapshot, the page position, and top manufacturers and risk classes across all matches                               |
| `dataset.update`                            | Whether a newer daily file is being checked, downloaded or indexed, with percent and time left                                                          |
| `localData`                                 | Folder and size of the device data on this computer                                                                                                     |
| `returnedByApi`, `matched`                  | Actor and reference results: records in the response and records left after local matching. Device results: both equal `total`                          |
| `returned`, `truncated`, `locallyTruncated` | Output count, any truncation (paging or output), and local output truncation                                                                            |
| `decoded.FIELD`                             | Raw numeric ID, translated label and resolved/unresolved status                                                                                         |
| `pagination`                                | Actor and reference results: pages fetched, source page URLs and whether the query exhausted its continuation links                                     |
| `flags`                                     | `true`, `false` or `null` for unknown/unrecognized values                                                                                               |
| `intendedPurpose.status`                    | `public-record` or `missing`; neither verifies a controlled current IFU                                                                                 |
| `documents`                                 | Explicitly unverified IFU, declaration and certificate evidence; no fabricated URLs                                                                     |
| Investigation `failures`                    | Failed steps, distinct from successful empty searches                                                                                                   |

Device results reflect the snapshot date: devices registered since that file was generated are missing, and EUDAMED notes that the daily extract does not yet carry every device attribute. An empty search is evidence about that query. It is not proof that the device does not exist or is non-compliant. An ISO 13485 certificate addresses a quality-management system; it does not replace product-specific documentation. See [the evidence workflow](docs/evidence-workflow.md).

## Configuration and bounds

| Environment variable         | Default                                                               | Range / purpose                                                                                                     |
| ---------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `EUDAMED_DATA_DIR`           | OS cache folder (see [How device data works](#how-device-data-works)) | Absolute path to a new or empty folder for the downloaded file and its index                                        |
| `EUDAMED_AUTO_SYNC`          | `true`                                                                | `false` or `0`: never download during a search; run `npx -y @t4dhg/mcp-eudamed sync` instead                        |
| `EUDAMED_BULK_URL`           | `https://api.datalake.sante.service.ec.europa.eu/eudamed-udi-full/`   | HTTPS daily device file, without credentials, query or fragment                                                     |
| `EUDAMED_MIN_RECORDS`        | `1000000`                                                             | A new file with fewer valid records is rejected and the previous snapshot kept                                      |
| `EUDAMED_PROGRESS_WAIT_MS`   | `25000`                                                               | 0–3600000; how long a device tool waits for the first download when the client asks for progress; 0 answers at once |
| `EUDAMED_BASE_URL`           | `https://api.datalake.sante.service.ec.europa.eu/eudamed`             | HTTPS actor and reference API, without credentials, query or fragment                                               |
| `EUDAMED_API_VERSION`        | `v1.0`                                                                | Version string such as `v1.0`, for the API and the daily file                                                       |
| `EUDAMED_TIMEOUT_MS`         | `15000`                                                               | 1–120000; each API request attempt including body reads                                                             |
| `EUDAMED_MAX_PAGES`          | `10`                                                                  | 1–50 pages per actor or reference query; combined record cap 10,000                                                 |
| `EUDAMED_MAX_RETRIES`        | `2`                                                                   | 0–3 retries after the initial attempt                                                                               |
| `EUDAMED_CACHE_TTL_MS`       | `60000`                                                               | 0–86400000; actor response TTL                                                                                      |
| `EUDAMED_REFERENCE_TTL_MS`   | `3600000`                                                             | 0–86400000; reference response TTL                                                                                  |
| `EUDAMED_MAX_RESPONSE_BYTES` | `10000000`                                                            | 1–50000000; streamed API body cap (not the daily file)                                                              |

API requests are serialized. The cache holds at most 32 validated responses and stores only projected actor data. References are joined using `CODE + ID` within the requested language. Redirects are rejected. GET retries apply to network failures, timeouts, HTTP 429 and 500/502/503/504. Retry-After is honored; a cooldown over 30 seconds ends the request instead of retrying early.

The daily file download resumes after an interruption, restarts if EUDAMED replaces the file mid-download, and checks free disk space before it starts. A new snapshot replaces the previous one only if it holds at least `EUDAMED_MIN_RECORDS` valid records, at least 80% of the previous snapshot's count, and no more than 1% invalid records (or 10, if that is larger). A failed update keeps the previous snapshot and is retried after about 30 minutes. The exception is low disk space: if the disk cannot hold the old snapshot alongside the new download and index, the old snapshot is deleted first, the record-count comparison is skipped, and the update reports that it did so.

Device output defaults to 20 records (maximum 100), with `offset` up to 100,000; references default to 100 (maximum 500). Investigation defaults to up to 10 records per identity query, 10 target records, 10 separate portfolio-context records, 10 alternative candidates, 3 discovered manufacturers and 3 representatives; maxima are 20 records per group and 5 operators per category. Representative lookups concern targets, or portfolio records when no target identity was supplied. The HTTP adapter rejects actor and reference queries with over 10,000 combined records and follows only validated continuation links within the page cap. MCP output is capped at 250 KB; narrow the query or reduce limits if exceeded. These are **local safeguards**, not claims about upstream pagination. An investigation can perform several local searches and sequential API requests and retries; `deadlineMs` limits the whole investigation (default 60000, maximum 300000), including queue waits, retries and body reads. MCP cancellation stops queued requests, active fetches, retry waits and running local searches. Other requests remain usable. The library accepts `{ signal }` as a separate request-options argument.

## Development and verification

```bash
npm ci
npm run lint
npm run format:check
npm run typecheck
npm run test:coverage
npm run test:stdio
npm run test:dataset
npm run test:package
```

Unit and MCP protocol tests are deterministic and use synthetic data, including a small synthetic daily file. Built stdio checks verify transport initialization, discovery, resources, validation and the preparing-dataset response without live network access. `npm run test:dataset` downloads, indexes and searches a synthetic file through the built worker threads. [CI](https://github.com/t4dhg/mcp-eudamed/actions/workflows/ci.yml) also checks the npm tarball, installs it with strict engine checks, audits its runtime dependencies and exercises the installed command and library on Node.js 22.16, 24 and 26. Coverage gates include the adapter, the local dataset, investigation and MCP registrations.

Live checks are opt-in:

```bash
npm run test:live
EUDAMED_SMOKE_FULL_SYNC=1 EUDAMED_SMOKE_PRIMARY_DI=YOUR_KNOWN_UDI npm run test:live
```

The first command checks reference data, the first 64 KiB of the daily device file (version, size, age of at most 3 days, record shape and the exact set of columns), a known actor (`EUDAMED_SMOKE_ACTOR_ID`, default `GB-MF-000017972`) and `eudamed_status`. `EUDAMED_SMOKE_LANGUAGE` selects a reference language (default `en`); `EUDAMED_SMOKE_EXPECT_LEGISLATION` optionally asserts a known substring such as `2017/746` in the decoded legislation label; `EUDAMED_SMOKE_ACTOR_NAME` adds actor-name discovery. The second command also downloads and indexes the full daily file into a temporary folder and looks up a known device, so run it on a machine with the disk space. Live data can change; a failed check requires investigation rather than automatically rewriting fixtures. Payloads and actor contacts are not logged.

See [CONTRIBUTING.md](CONTRIBUTING.md), [API contract notes](docs/api-contract.md), and [SECURITY.md](SECURITY.md).

## API scope

Implemented: anonymous downloads of the [EUDAMED UDI daily extract](https://developer.datalake.sante.service.ec.europa.eu/api-details#api=api-SANTE-eudamedfull-v1-0&operation=eudamed-udi-full) (`/eudamed-udi-full`, JSON Lines) and anonymous JSON GETs to [`/actors` and `/reference`](https://developer.datalake.sante.service.ec.europa.eu/api-details#api=94b9e658-d721-4b58-8d96-022c490f7a17&operation=411c8f92-26fa-4451-9377-7a13b5d17915), verified against the live services on 8 December 2026. The former `/udi` per-device endpoint no longer exists upstream. Details are in the [API contract notes](docs/api-contract.md).

Not implemented: certificate-portal scraping, IFU downloads, writes, the CSV variant of the extract or legal-rule evaluation. Actor and reference pagination follows documented nextLink values. Uptime commitments remain unverified. This package covers the public device, actor and reference data, not every EUDAMED module.

MIT licensed.

## Company discovery and full UDI inputs

Call `eudamed_discover_actors` with a company name. It queries legal and abbreviated names independently, deduplicates identical organizational projections and preserves distinct candidates. Confirm the country, role and legal identity before using a candidate SRN with `eudamed_investigate`. A company portfolio remains separate from a particular device's evidence.

The actor API requires an exact registered name in observed name queries. A shortened name can return no matches even when the public portal finds the company. For a manufacturer with registered devices, `eudamed_devices` with `manufacturerName` finds part of the name in the local snapshot and its `facets` list the matching SRNs. Otherwise follow `portalUrl` in a browser for partial-name discovery. Then verify the SRN with `eudamed_actors`. This server does not automatically browse the portal. [Coverage and source details](docs/coverage.md).

`manufacturerSrn` requires the form `US-MF-000000001` (synthetic example), not a company name. `actorId` accepts economic-operator SRNs or four-digit notified body IDs. Validation checks syntax, not registration existence.

`primaryDi` also accepts a parenthesized GS1 UDI starting with `(01)` and a valid 14-digit GTIN, for example `(01)00012345678905(10)TESTLOT`. Only the DI is searched; production identifiers are not query filters. `identifier` preserves the original input, extracted DI, recognized format and whether it changed. Invalid or ambiguous `(01)` fields are rejected. Raw DIs, including legacy identifiers, remain strings and are not padded or coerced. This is DI extraction, not validation of every UDI production field or a universal HIBCC/ICCBBA/barcode parser. See [GS1 application identifiers](https://www.gs1.org/gs1-application-identifiers).

## Installation and workflow verification

`npm run test:package` packs the actual artifact, installs it into a clean temporary project, imports the library and exercises the installed executable over MCP stdio. It requires npm registry access for dependencies.

See [maintenance](docs/maintenance.md) for scheduled contract checks and handling API changes.

## Independence and attribution

EUDAMED MCP is an independent, unofficial open-source project. It is **not developed, commissioned, endorsed or supported by the European Commission**, and is not affiliated with the European Commission.

The header reproduces the [European Commission logo supplied by the EUDAMED portal](https://ec.europa.eu/tools/eudamed/assets/images/ecl/ec/logo/logo-ec--en.svg), with an adjacent EUDAMED label. The logo remains the property of its respective owner and is not covered by this project’s MIT license.

EUDAMED is the European Commission’s European Database on Medical Devices. References to EUDAMED identify the public service this project integrates with; they do not imply official status or endorsement. For official information, visit the [European Commission’s EUDAMED website](https://health.ec.europa.eu/medical-devices-eudamed/overview_en).

Public database records do not independently establish a device’s conformity. This software provides research assistance, not a regulatory determination.
