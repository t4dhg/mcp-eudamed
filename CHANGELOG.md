# Changelog

## [0.4.1] - 2026-12-26

### Security

- Refresh the lockfile to `hono` 4.13.28, reached through the MCP SDK, for advisory GHSA-fchq-xxfc-3c5m (its AWS Lambda adapters, which this server does not use). Fresh installs of 0.4.0 already resolve the patched release, so the server behaves as in 0.4.0.

## [0.4.0] - 2026-12-10

EUDAMED removed per-device queries from its public API in December 2026 and now publishes device records only as one daily file. Every device search in 0.3.0 fails against the live service. This release moves device search onto that file, downloaded and indexed on your computer.

### Breaking

- Device searches no longer call the API. The first device search each day checks for a new daily file (about 1.8 GB) and, if there is one, downloads and indexes it in the background. Until the first download has finished, `eudamed_devices` and `eudamed_investigate` return `status: "preparing-dataset"` with progress and a retry time instead of results. Clients that send a progress token wait instead, with MCP progress notifications, for up to `EUDAMED_PROGRESS_WAIT_MS` (default 25 s). The data takes several GB in the operating system's cache folder or `EUDAMED_DATA_DIR`.
- Requires Node.js 22.16 or later (or 24 and later), the first Node 22 release whose built-in SQLite includes full-text search (FTS5).
- `tradeName` and `deviceName` on `eudamed_devices` now match anywhere in the name, ignoring case and accents. Use `exact: true` for whole names. `nomenclatureCode` is now an EMDN prefix; `exact: true` requires the whole code.
- `eudamed_devices` and `eudamed_investigate` are annotated as not read-only, because they store data on this computer. They still never write to EUDAMED.
- Device provenance reports `coverage: "public-extract-snapshot"` with the file's ETag, date and record count and the local query, instead of an API URL and `coverage: "unknown"`. Device results no longer carry upstream pagination.
- `eudamed_status` reports the published file, the local copy, any update in progress and an actor control. Its states are now `available`, `update-available`, `syncing`, `not-downloaded`, `local-data-unreadable`, `upstream-unavailable` and `inconclusive`; `probable-device-dataset-outage` is gone.

### Added

- Keyword search across trade name, device name, model, reference, manufacturer name and intended purpose, with word-prefix matching and relevance ranking (`keywords`, `keywordFields`). Words of one or two letters match whole words; at most 12 words.
- `manufacturerName` filter, matching part of the name.
- Exact `total`, `offset` paging and `facets` (top manufacturers and risk classes across all matches, whenever there are more matches than `limit`) on device results.
- `eudamed_delete_local_data` tool. The server instructions ask the agent to offer it when the user has finished. Results show the data folder from `~` rather than with the account's home path.
- `sync` command (`npx -y @t4dhg/mcp-eudamed sync`) to download the data in the foreground, with progress.
- `EUDAMED_DATA_DIR`, `EUDAMED_AUTO_SYNC`, `EUDAMED_BULK_URL` and `EUDAMED_MIN_RECORDS` settings. The data folder must be new or empty; the server marks it and never writes to or deletes from a folder holding other files.
- Downloads resume across sessions, restart if the file changes mid-download, check free disk space first, and replace the previous snapshot only after validation and after it is flushed to disk (unless the disk cannot hold both, when the old one is deleted first). Several sessions share one data folder with a lock, and a session that loses the lock while paused stops instead of writing over the other's files. Device tools report `status: "dataset-unavailable"` when preparation fails or automatic download is off.

### Security

- Refresh the lockfile to `cross-spawn` 7.1.2, reached through the MCP SDK, for advisories GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f (Windows command and argument injection). Fresh installs of any version already resolve the patched release. Raise the development-only `minimatch` override floor to 11.0.11.

### Fixed

- The weekly live contract check now always checks the daily device file, an actor and the status tool. It previously checked only reference data unless repository variables were set, so it stayed green while device search was broken.

## [0.3.0] - 2026-11-12

### Added

- Read-only `eudamed_status` with uncached historical device and actor controls, per-probe evidence and conservative outage classification. Investigations run it when every attempted device query returns HTTP 404.
- Device filters for risk class, applicable legislation, EMDN nomenclature code and special device type. Risk class accepts numeric IDs or English labels resolved through CODE-scoped reference data.

### Changed

- `provenance.truncated` now includes incomplete upstream pagination as well as local output caps. Consumers that need the former local-only meaning must use `provenance.locallyTruncated`.
- Explicitly document exact trade-name matching, manual portal fallback and the distinction between category candidates and verified certificate holders.

### Fixed

- Preserve HTTP status, query URL, retrieval time and bounded response-body evidence instead of reporting only a status code. Incomplete or truncated bodies are marked; body-read failures retain received HTTP evidence.
- Guard CODE-specific decoded labels against identical IDs in different reference categories, including Class III and Antarctica.

## [0.2.1] - 2026-11-09

### Fixed

- Reject continuation links that add, change or repeat query parameters so a later page cannot silently change the scope of the original evidence query.
- Isolate pagination metadata returned to callers from the cached copy.

## [0.2.0] - 2026-11-04

### Changed

- Migrate runtime validation from Zod 3 to patched Zod 4 and raise the MCP SDK floor. Exported schema-derived TypeScript types now use Zod 4; the runtime still requires Node 22 or later. Use Node 24 for development.
- Refresh runtime and development dependency locks, upgrade lint tooling with scoped minimatch overrides and align Vitest with its coverage provider.

### Fixed

- Reject an oversized upstream record collection before visiting its elements, preserving existing response, pagination and output limits.
- Clean obsolete emitted files before building. Inspect the actual tarball for lifecycle declarations, missing entry points, test fixtures, nested archives and unintended configuration files.
- Enforce all-dependency audits and strict fresh-consumer checks in CI and release staging, including the installed library and credential-free stdio handshake, all five tools, resources, prompts, validation and shutdown.

## 0.1.1 - 2026-10-18

- Updated npm installation instructions, project presentation and EUDAMED header.
- Added prominent independent-project disclosure and European Commission attribution.
- Added package, compatibility and quality badges with CI-backed Codecov reporting.
- Added manual MCP registry publication using GitHub OIDC.

No runtime behavior changes.

## 0.1.0 - 2026-10-18

Initial release:

- Read-only device search, actor verification, company-name discovery, reference decoding and bounded evidence investigations.
- Exact legal/abbreviated company-name queries with candidate provenance and public-portal guidance for partial names.
- Role-aware SRN validation and extraction of valid parenthesized GS1 (01) identifiers, preserving original inputs.
- Validated continuation links, bounded pagination, retries, cancellation, caching and explicit coverage limits.
- Separate target and portfolio evidence, identity conflicts, document gaps and concise reports.
- Synthetic regression tests, autonomous assistant workflow evaluation and clean-package installation checks.
- Separate scheduled live API checks, dependency updates and staged release workflow.
