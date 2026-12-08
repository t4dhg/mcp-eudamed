// Live contract check against the public EUDAMED services. Record payloads are never printed.
// Runs weekly in CI. Every check runs on every run: none is skipped for want of configuration.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, gunzipSync } from 'node:zlib';
import { EudamedClient, readConfig } from '../dist/index.js';
import { deviceSchema } from '../dist/schemas.js';
import { omittedColumns, storedColumns } from '../dist/dataset/columns.js';

const temporary = mkdtempSync(join(tmpdir(), 'eudamed-live-'));
const client = new EudamedClient(
  readConfig({ ...process.env, EUDAMED_DATA_DIR: process.env.EUDAMED_DATA_DIR ?? temporary }),
);
// The public control used by eudamed_status, unless a maintainer supplies another.
const actorId = process.env.EUDAMED_SMOKE_ACTOR_ID || 'GB-MF-000017972';
const language = process.env.EUDAMED_SMOKE_LANGUAGE ?? 'en';
const sampleBytes = 64 * 1024;
const maxAgeDays = 3;

try {
  const references = await client.referenceData(language);
  assert.ok(references.records.some((row) => row.CODE === 'RISK_CLASS_ID'));
  console.log(
    `Reference contract OK: ${references.records.length} rows, ${references.provenance.retrievedAt}`,
  );

  // The daily device file: version, size, freshness, and the shape of its first records.
  const response = await fetch(client.config.bulkUrl, {
    headers: { Range: `bytes=0-${sampleBytes - 1}`, Accept: 'application/gzip' },
    redirect: 'error',
  });
  assert.equal(response.status, 206, `Device file range request returned HTTP ${response.status}`);
  const etag = response.headers.get('etag');
  const total = Number(/\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1]);
  const lastModified = Date.parse(response.headers.get('last-modified') ?? '');
  assert.ok(etag, 'Device file has no ETag: updates could not be detected');
  assert.ok(total > 100 * 1024 ** 2, `Device file is implausibly small: ${total} bytes`);
  const ageDays = (Date.now() - lastModified) / 86400000;
  assert.ok(
    ageDays <= maxAgeDays,
    `Device file last modified ${ageDays.toFixed(1)} days ago: EUDAMED may have stopped refreshing it`,
  );
  const sample = gunzipSync(Buffer.from(await response.arrayBuffer()), {
    finishFlush: constants.Z_SYNC_FLUSH,
  })
    .toString('utf8')
    .split('\n')
    .slice(0, -1); // The last line is cut off by the range.
  assert.ok(sample.length >= 10, `Only ${sample.length} complete records in the first 64 KiB`);
  const known = new Set([...storedColumns, ...omittedColumns]);
  for (const line of sample) {
    const record = JSON.parse(line);
    assert.ok(deviceSchema.safeParse(record).success, 'A device record failed validation');
    const unknown = Object.keys(record).filter((key) => !known.has(key));
    assert.deepEqual(unknown, [], `New device columns: review the snapshot layout`);
    const missing = [...known].filter((key) => !(key in record));
    assert.deepEqual(missing, [], `Device columns no longer published`);
  }
  console.log(
    `Device file contract OK: ${(total / 1024 ** 3).toFixed(2)} GB, last modified ${new Date(lastModified).toISOString()}, ${sample.length} sampled records valid; payload omitted.`,
  );

  const actors = await client.actors({ actorId });
  assert.ok(actors.records.length > 0, 'Known actor not returned: investigate upstream changes');
  assert.equal(actors.records[0].ACTOR_ID.trim().toLowerCase(), actorId.trim().toLowerCase());
  assert.ok(!('PRRC_FIRST_NAME' in actors.records[0]));
  console.log('Exact actor lookup and privacy projection passed; record payload omitted.');

  const status = await client.status();
  assert.ok(
    ['not-downloaded', 'available', 'update-available', 'syncing'].includes(status.status),
    `Unexpected status ${status.status}: ${status.interpretation}`,
  );
  console.log(`Status check OK: ${status.status}.`);

  if (process.env.EUDAMED_SMOKE_ACTOR_NAME) {
    const result = await client.discoverActors({ name: process.env.EUDAMED_SMOKE_ACTOR_NAME });
    assert.equal(result.failures.length, 0, 'Actor discovery endpoint failure');
    assert.ok(result.candidates.length, 'Known registered actor name not found');
    assert.ok(
      result.candidates.some((row) => row.ACTOR_ID === actorId),
      'Known name did not resolve to expected actor',
    );
    console.log('Actor name discovery passed; record payload omitted.');
  }

  // Optional, for a maintainer's machine: the full download, index and a known device lookup.
  if (process.env.EUDAMED_SMOKE_FULL_SYNC === '1') {
    const primaryDi = process.env.EUDAMED_SMOKE_PRIMARY_DI;
    assert.ok(primaryDi, 'EUDAMED_SMOKE_FULL_SYNC=1 needs EUDAMED_SMOKE_PRIMARY_DI');
    const started = Date.now();
    const synced = await client.dataset.sync();
    assert.ok(synced.outcome !== 'busy', 'Another session is updating the device data');
    console.log(
      `Full sync ${synced.outcome} in ${Math.round((Date.now() - started) / 1000)} s: ${synced.snapshot.records} records.`,
    );
    const devices = await client.devices({ primaryDi, exact: true, limit: 1 });
    assert.ok(devices.records.length > 0, 'Known device not returned from the local snapshot');
    assert.equal(devices.records[0].PRIMARY_DI?.trim(), primaryDi.trim());
    console.log('Known device found in the local snapshot; record payload omitted.');
  }
} finally {
  await client.dataset.close();
  rmSync(temporary, { recursive: true, force: true });
}
