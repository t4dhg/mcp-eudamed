# Public API contract and integration boundaries

This server uses two public EUDAMED services on the DG SANTE Data Lake. Neither required authentication in live verification on 8 December 2026. Field shapes were inspected directly; this is an observed contract, not a formal service guarantee.

| Service                                                                                | Used for                              | Request                                                                         |
| -------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------- |
| UDI daily extract, `https://api.datalake.sante.service.ec.europa.eu/eudamed-udi-full/` | Every device search, on this computer | GET with `format=json` and `api-version=v1.0`, ranged for checks and resumption |
| Public API, `https://api.datalake.sante.service.ec.europa.eu/eudamed`                  | `/actors` and `/reference`            | JSON GET with `format=json` and `api-version=v1.0`                              |

## Device data: the UDI daily extract

In December 2026 EUDAMED removed per-device queries from its public API. A request to the former device endpoint now returns HTTP 404 with the body `{"statusCode":404,"message":"Resource not found"}` for any filter, and the published definition of the public API lists only `actors` and `reference`. Device records are published instead as one file:

- **Format.** One gzip file of JSON Lines, one device record per line: 8,123,459 records on 8 December 2026. On 8 December 2026 it was 1,834,797,853 bytes compressed and about 14 GB uncompressed. A CSV variant (`format=csv`, 1,591,912,093 bytes that day) exists; this server does not use it.
- **Schedule.** Regenerated daily between 06:00 and 06:35 CET and available from 07:00 CET, according to the developer guide.
- **No query interface.** There is no filtering, paging or single-record lookup. Clients download the whole file.
- **HTTP behaviour.** `Range` requests are honoured (`206` with `Content-Range`). Responses carry `ETag`, `Last-Modified` and `Content-Length`. `If-Match` returns `412` if the file changed between ranged reads; `If-None-Match` returns `304` when unchanged. `HEAD` returns `404`, so it cannot be used to read headers. The published rate limit is 600 requests per 60 seconds.
- **Records.** Each record has 60 columns with the same uppercase names the former device endpoint used (`PRIMARY_DI`, `BASIC_UDI`, `MF_SRN`, `TRADE_NAME`, …). Integer fields are JSON numbers. The sample inspected had one record per Primary DI, with `LATEST_VERSION` equal to 1 throughout.

The [catalogue entry](https://developer.datalake.sante.service.ec.europa.eu/api-details#api=api-SANTE-eudamedfull-v1-0&operation=eudamed-udi-full) and its [developer guide](https://api.datalake.sante.service.ec.europa.eu/files/download?file_name=SDP/EUDAMED_API_Bulk_Data_Extract_Developer_Guide.pdf&api-version=v1.0) (dated 3 December 2026) are the upstream references. The guide's code samples use the path `/eudamed-full`, which returns 404; the working path is `/eudamed-udi-full`, with or without the trailing slash.

### How the server uses it

- **Freshness check.** On the first device search after each 07:00 Brussels publication boundary, the server sends `GET` with `Range: bytes=0-0` and compares the returned `ETag` with the local snapshot's. An unchanged file is not downloaded again. A failed check is retried after 10 minutes and does not block searches of an existing snapshot.
- **Download.** The file streams to a partial file in the data folder. An interrupted download resumes with `Range` and `If-Match`; a `412` discards the partial file and starts again. The final size must equal the advertised total. A download stalled for 60 seconds is retried.
- **Index.** A worker thread decompresses the file, validates each record against the device schema and writes it to a new SQLite database through Node's built-in `node:sqlite`. It stores 54 columns and omits 6: the three multilingual actor-name JSON fields (about 250 bytes per record, duplicating `MF_NAME` and `AR_NAME`) and three internal identifiers (`UDI_DI_DATA_ULID`, `BASIC_UDI_DATA_UUID`, `BASIC_UDI_DATA_ULID`). Columns outside both lists are not stored, but their names are recorded with the snapshot and shown by `eudamed_status`, so a format change is visible.
- **Validation and swap.** The new database replaces the old one only if it holds at least `EUDAMED_MIN_RECORDS` valid records (default 1,000,000), at least 80% of the previous snapshot's count, and no more than 1% invalid records (or 10, if that is larger). Otherwise the previous snapshot stays in use and the error is recorded for `eudamed_status`. A failed update is retried after about 30 minutes.
- **Disk space.** Before downloading, the server checks free space for the file, an estimated index and 512 MB of headroom. If there is room only without the previous snapshot, it deletes that first and says so.
- **Concurrency.** A lock file with a heartbeat lets several sessions share one data folder; only one downloads, and the others report its progress. A lock without a heartbeat for 60 seconds is treated as abandoned.

### Search semantics

Searches run in a worker thread against the local snapshot. Cancelling a request stops its scan.

| Input                                                         | Matching                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `primaryDi`, `basicUdi`, `reference`, `manufacturerSrn`       | Whole value, ignoring case and surrounding spaces (indexed)                                                              |
| `tradeName`, `deviceName`, `manufacturerName`                 | Anywhere in the name, after removing accents, case and extra spacing; `exact=true` compares the whole normalized name    |
| `keywords`, `keywordFields`                                   | SQLite FTS5 with `unicode61 remove_diacritics 2`: every word must begin a word in the chosen fields; ranked by relevance |
| `nomenclatureCode`                                            | EMDN prefix (indexed); `exact=true` compares the whole code                                                              |
| `riskClass`, `applicableLegislationId`, `specialDeviceTypeId` | Numeric equality; risk-class labels resolve through `RISK_CLASS_ID` reference rows first                                 |

Keyword fields are trade name, device name, model, reference, manufacturer name and intended purpose (`MEDICAL_PURPOSE`). Intended purpose was filled in for 1.7% of records in a 76,122-record sample, so it is searched together with the other fields by default.

Results report the exact number of matches, page with `limit` and `offset`, and, when there are more matches than returned, the ten most common manufacturers and the risk classes across all matches.

## Actors and references

Every request is a JSON GET. Responses use `{ "value": [...], "nextLink": "optional continuation URL" }`.

| Endpoint     | Query mapping                                                                                                                            |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `/actors`    | `actorId → ACTOR_ID`; discovery: `name → NAME` and `ABBREVIATED_NAME` separately, `country → ACT_COUNTRY_ISO2_CODE`, `role → ACTOR_TYPE` |
| `/reference` | `language → LANGUAGE`                                                                                                                    |

Company-name matching on `/actors` is exact; do not depend on substring, wildcard or fuzzy matching there. Actor discovery exposes exact legal and abbreviated name searches; verify candidate SRNs before portfolio queries. For part of a manufacturer's name, search devices with `manufacturerName`, which finds only manufacturers that have registered devices.

The client follows validated nextLink values within EUDAMED_MAX_PAGES and reports whether continuation remains. `coverage=unknown` is retained for actor and reference results even when a local limit did not truncate anything.

Reference IDs are only meaningful with their CODE and language. For example, the same ID in `RISK_CLASS_ID` and `STATUS_ID` must not collide. Unknown IDs retain their numeric value and an unresolved label. The server does not hard-code risk classes or infer a legal conformity route from them. Reference data has no EMDN descriptions.

## Records and validation

Identifiers remain strings. Normalized strings are trimmed; raw device fields remain intact. The exported `parseEmbeddedJson` helper parses encoded values defensively, but raw fields are not silently rewritten.

Device validation requires at least one non-null identity field and validates known scalar fields while retaining unknown fields. Actor validation projects an allowlist of organizational fields and discards all other fields before caching. Reference rows require numeric integer ID and string CODE, LANGUAGE and VALUE. Unexpected known-field types, malformed JSON or missing envelopes are errors, not empty lists.

## Reliability and provenance

The HTTP adapter owns URL encoding, versioning, request serialization, bounded retries, stream-size checks, validation and bounded TTL caching for actors and references. It retries only transient read failures. A successful empty response can be cached; errors cannot. Cache hits retain the source retrieval time. Returned copies prevent consumers from modifying cached records.

Device results carry `coverage: "public-extract-snapshot"`, the daily file's URL as `sourceUrl`, its download time as `retrievedAt`, its ETag, publication date and record count as `snapshot`, and the local query as `localQuery`. They reflect the snapshot date: devices registered since are missing, and EUDAMED notes that the extract does not yet carry every device attribute.

The exact query URL is included intentionally in returned evidence. It is not written to logs. A custom HTTPS base or bulk URL is an operator-selected trust boundary: data comes from that host, and `sourceUrl` exposes that host. Do not describe custom-host responses as independently verified Commission evidence.

All upstream strings are untrusted data. Applications consuming the reusable client must escape values when rendering HTML and must not execute instructions found in records.

## Errors

Library errors expose `code`, `status` where available, and `retryable`. Codes are `HTTP`, `NETWORK`, `TIMEOUT`, `SCHEMA`, `SIZE`, `JSON`, `CANCELLED`, `DEADLINE`, `DATASET` and `DISK`. Input validation uses Zod errors. Device searches throw `DatasetNotReadyError` while there is no searchable snapshot; its `readiness` says whether the data is being prepared, the update failed or automatic download is off. The MCP tools turn it into `status: "preparing-dataset"` or `"dataset-unavailable"` rather than an error.

HTTP errors retain the query URL, status, observation time and an untrusted response-body excerpt capped at 4 KiB (or the configured response byte limit, if smaller), with explicit truncation and body-read-failure markers. A broken body stream preserves the received HTTP status and partial body; caller cancellation still takes precedence. Arbitrary exception text remains redacted. The manual device-portal link is guidance for a human, never an automated fallback.

The device tool retains valid device evidence if reference decoding fails, exposing `referenceError`. Investigation records per-step failures and returns `status=partial`; failed steps are null rather than fabricated empty successes.

## Investigations

Investigation requests accept `deadlineMs` (default 60000, maximum 300000). Client methods accept a separate `{ signal }` request-options argument; the deadline spans queued work, active requests, retries, body reads and local searches. Investigation keeps partial evidence after cancellation or expiration. Discovery queries each supplied identity field separately in priority order: Primary DI, Basic UDI, trade name, device name, reference, matching names as whole values. It exposes conflicts and alternatives instead of silently combining contradictory filters. If the device data is not ready, the investigation answers with the same preparing-dataset status as device search.

## Data status

`eudamed_status` never downloads or changes anything. It reads the published file's ETag, date and size with a one-byte ranged request, checks that the local snapshot opens and has the expected layout, reports any update in progress, and runs an uncached control lookup of manufacturer `GB-MF-000017972` (last known good 2026-11-09). A control can change: this is diagnostic evidence, not definitive outage detection. Its states are described in the [README](../README.md#data-status-and-category-searches).

Sources: [DG SANTE catalogue](https://developer.datalake.sante.service.ec.europa.eu/apis), [European Commission EUDAMED overview](https://health.ec.europa.eu/medical-devices-eudamed/overview_en).
