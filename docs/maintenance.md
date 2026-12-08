# Maintenance and upstream changes

The weekly **Public API contract** workflow runs `npm run test:live`. Every check runs on every run, with no configuration needed:

- reference decoding;
- the first 64 KiB of the UDI daily extract: HTTP 206, an ETag, a plausible size, a `Last-Modified` date at most 3 days old, records that pass the device schema, and exactly the known set of columns (stored plus deliberately omitted), so an added or removed column fails the check;
- a known actor, by default the public control `GB-MF-000017972` used by `eudamed_status`;
- `eudamed_status` itself.

Optional repository Actions variables add checks: `EUDAMED_SMOKE_ACTOR_ID` replaces the actor control and `EUDAMED_SMOKE_ACTOR_NAME` adds name discovery. Store them as variables, not source fixtures. The full download, index and known-device lookup (`EUDAMED_SMOKE_FULL_SYNC=1` with `EUDAMED_SMOKE_PRIMARY_DI`) needs several GB of disk and is meant for a maintainer's machine, not the scheduled workflow. Logs omit record payloads. GitHub's normal workflow notification settings control alerts.

Treat live failures separately from deterministic CI:

1. Inspect HTTP/timeout versus schema/identity failures. Retry a transient outage once; do not weaken assertions to make an outage green.
2. For the daily extract, compare the catalogue entry and developer guide with a ranged sample. A column change means updating `src/dataset/columns.ts` and bumping `SNAPSHOT_SCHEMA_VERSION` so existing snapshots are rebuilt. Before the first bump after 0.4.0, put the schema version into the snapshot and manifest file names: today the snapshot name depends only on the ETag, so two installed versions sharing one data folder would each treat the other's snapshot as unusable and rebuild it in turn. A stale `Last-Modified` date means EUDAMED did not publish; check its landing-page notices before changing anything.
3. For actors and references, compare the official API definition and user guide with a narrowly filtered response. Check each advertised continuation URL, field type and reference join. Do not dump actor contact fields into logs or issues.
4. Compare a positive control in the public portal. Record query, observation time, selected status/history filters and whether the search actually completed. A timeout is not a negative search.
5. Reproduce changed contracts with synthetic fixtures before modifying the adapter. Keep unknown values unknown and update compatibility notes.
6. Run deterministic checks and the stdio, dataset and clean-package smoke tests. When changing tool descriptions or workflows, also check how an MCP client actually uses them, and review explanations as well as structured assertions.

Watch the EUDAMED landing page for service notices. Its notice of 4 December 2026 announced the move of device data to the daily extract; scheduled releases and downtime are announced there too.

Dependabot proposes weekly npm and GitHub Actions updates. Review changes and CI; no automatic merging or publication is configured. Publish fixes through the staged release procedure in CONTRIBUTING.md. Never publish directly to work around a failing release gate.
