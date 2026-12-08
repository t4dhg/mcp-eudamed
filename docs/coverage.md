# Coverage, freshness and discovery

## Device data

Since December 2026 every device search runs against EUDAMED's UDI daily extract, downloaded to this computer. Sources checked on 8 December 2026:

- [Catalogue entry for the UDI daily extract](https://developer.datalake.sante.service.ec.europa.eu/api-details#api=api-SANTE-eudamedfull-v1-0&operation=eudamed-udi-full)
- [Bulk data extract developer guide](https://api.datalake.sante.service.ec.europa.eu/files/download?file_name=SDP/EUDAMED_API_Bulk_Data_Extract_Developer_Guide.pdf&api-version=v1.0), dated 3 December 2026
- [Public device search](https://ec.europa.eu/tools/eudamed/#/screen/search-device), for manual cross-checks

**Coverage.** The extract holds every public device record EUDAMED includes in it, 8,123,459 on 8 December 2026. EUDAMED notes that it does not yet carry every device attribute. `coverage: "public-extract-snapshot"` records that a result comes from this extract; it is not a claim that the extract equals the registry.

**Freshness.** The file is regenerated once a day between 06:00 and 06:35 CET and published from 07:00 CET. A device registered or changed after that run appears in the next day's file. Device results carry the file's `Last-Modified` date (`provenance.snapshot.lastModified`) and the time it was downloaded (`retrievedAt`). Neither is the date an individual record was last updated.

**Field fill rates.** In a 76,122-record sample taken on 8 December 2026:

| Field                                                                               | Filled in |
| ----------------------------------------------------------------------------------- | --------- |
| `MF_NAME`, `MF_SRN`, `BASIC_UDI`, `REFERENCE`, `NOMENCLATURE_CODE`, `RISK_CLASS_ID` | 100%      |
| `DEVICE_NAME`                                                                       | 84%       |
| `TRADE_NAME`                                                                        | 78%       |
| `DEVICE_MODEL`                                                                      | 46%       |
| `AR_SRN`                                                                            | 40%       |
| `MEDICAL_PURPOSE` (intended purpose)                                                | 1.7%      |

So a keyword search restricted to intended purpose misses most relevant devices. Keyword search covers trade name, device name, model, reference, manufacturer name and intended purpose by default, and EMDN prefixes (`nomenclatureCode`) reach every device in a category because that field is always filled in. Reference data has no EMDN descriptions, so the server cannot translate a topic such as "skin" into EMDN codes by itself.

## Actors and references

Sources checked on 2026-10-17:

- [European Commission Public API user guide, production 2.27.0](https://webgate.ec.europa.eu/eudamed-help/en/files/Public%20API%20-%20user%20guide.pdf)
- [Official OpenAPI definition](https://webgate.ec.europa.eu/eudamed-help/en/files/Swagger%20OpenAPI%20file.yaml)
- [Public actor search](https://ec.europa.eu/tools/eudamed/#/screen/search-eo)

The guide describes two-hour production synchronization for the public API. This is the documented schedule, not a measured service guarantee or proof that an individual record has reached the Data Lake. `retrievedAt` records the fetch time, not the record's update time.

The guide documents continuation through `nextLink`. Its example describes 100 rows per page. Live filtered actor queries returned 1,000 records per page and used a `$after` continuation cursor. The client follows returned links without assuming a page size. It requires the same origin and endpoint, one copy of each original query parameter, and a single `$after` cursor. It rejects credentials and loops and stops at the configured page limit (10 by default) or 10,000 combined records. `pagination.complete` means no continuation remained for that query. `coverage` remains `unknown`: completing a query does not establish whole-registry coverage.

Live probes confirmed that a registered full company name matched the actor API while shortened and wildcard forms did not. The public actor portal resolved a shortened name. `eudamed_discover_actors` therefore searches exact legal and abbreviated names separately, preserves distinct candidates and returns a portal link for broader discovery. For manufacturers with registered devices, `eudamed_devices` with `manufacturerName` matches part of the name in the local snapshot. The server does not scrape the portal or invent candidate legal names.

## When a device is not found

Check the controlled label, use exact identifiers independently, and verify the legal manufacturer. Check the snapshot date: a device registered after the last daily file is not in it yet. Compare the public portal with appropriate status and history filters, and obtain a public record link from the manufacturer if unresolved. Keep manufacturer documentation distinct from registry observations. A portal timeout is inconclusive, not a negative search. No negative search establishes non-compliance.
